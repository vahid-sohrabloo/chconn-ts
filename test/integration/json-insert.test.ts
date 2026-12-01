import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, inject, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect, type StatementOptions } from "../../src/client/connection.js";
import { createPool } from "../../src/client/pool.js";
import { createColumn } from "../../src/columns/factory.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import type { Progress } from "../../src/protocol/server-packets.js";
import { BEST_EFFORT_DATE_INPUT } from "./version-rules.js";

const tcpUrl = inject("chUrl");
const httpUrl = inject("chHttpUrl");
const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(url: string, extra: ConnectOptions = {}): Promise<Connection> {
  const conn = await connect({ ...parseConnectionUrl(url), ...extra });
  conns.push(conn);
  return conn;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

async function rows(conn: Connection, sql: string): Promise<unknown[][]> {
  const out: unknown[][] = [];
  for await (const b of await conn.query(sql)) {
    for (let i = 0; i < b.rows; i++) out.push(b.columns.map((c) => c.at(i)));
  }
  return out;
}

async function table(conn: Connection, name: string, ddl: string): Promise<void> {
  await conn.exec(`DROP TABLE IF EXISTS ${name}`);
  await conn.exec(`CREATE TABLE ${name} ${ddl}`);
}

const NESTED =
  "(id UInt64, t DateTime64(3, 'UTC'), a Array(Array(Int32)), m Map(String, UInt64), " +
  "tp Tuple(x UInt8, y String), s Nullable(String)) ENGINE = MergeTree ORDER BY id";

const T0 = new Date(Date.UTC(2024, 4, 6, 7, 8, 9, 123));
const NESTED_ROWS = [
  {
    id: 18446744073709551615n,
    t: T0,
    a: [[1, -2], []],
    m: { k: 18446744073709551615n, j: 0n },
    tp: { x: 7, y: "q" },
    s: null,
  },
  { id: 1n, t: new Date(0), a: [], m: {}, tp: { x: 0, y: 'é€😀\n"' }, s: "v" },
];

async function checkNested(conn: Connection, t: string): Promise<void> {
  expect(
    await rows(conn, `SELECT id, toUnixTimestamp64Milli(t), a, m, tp, s FROM ${t} ORDER BY id`),
  ).toMatchInlineSnapshot(`
    [
      [
        1n,
        0n,
        [],
        Map {},
        {
          "x": 0,
          "y": "é€😀
    "",
        },
        "v",
      ],
      [
        18446744073709551615n,
        1714979289123n,
        [
          [
            1,
            -2,
          ],
          [],
        ],
        Map {
          "k" => 18446744073709551615n,
          "j" => 0n,
        },
        {
          "x": 7,
          "y": "q",
        },
        null,
      ],
    ]
  `);
}

/** Version rule BEST_EFFORT_DATE_INPUT: before 26.8 the statement sets best_effort itself. */
const DATE_SETTINGS: StatementOptions = BEST_EFFORT_DATE_INPUT
  ? {}
  : { settings: { date_time_input_format: "best_effort" } };

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

describe("JSONEachRow insert over HTTP (integration)", () => {
  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`inserts an array of objects: bigint, Date, nested values (compression ${compression})`, async () => {
      const conn = await open(httpUrl, { compression });
      const t = `chconn_ts_json_http_nested_${compression}`;
      await table(conn, t, NESTED);
      const progress: Progress[] = [];
      await conn.insert(
        `INSERT INTO ${t}`,
        { format: "JSONEachRow", values: NESTED_ROWS },
        { ...DATE_SETTINGS, onProgress: (p) => progress.push(p) },
      );
      await checkNested(conn, t);
      expect(progress.map((p) => p.writtenRows)).toEqual([2n]);
      await conn.exec(`DROP TABLE ${t}`);
    });
  }

  it("inserts a string, with or without a final newline, and keeps FORMAT JSONEachRow", async () => {
    const conn = await open(httpUrl);
    const t = "chconn_ts_json_http_string";
    await table(conn, t, "(id UInt32, s String) ENGINE = MergeTree ORDER BY id");
    await conn.insert(`INSERT INTO ${t} (id, s)`, {
      format: "JSONEachRow",
      values: '{"id":1,"s":"a"}\n{"id":2,"s":"b"}',
    });
    await conn.insert(`INSERT INTO ${t} FORMAT JSONEachRow;`, {
      format: "JSONEachRow",
      values: '{"id":3,"s":"c"}\n',
    });
    expect(await rows(conn, `SELECT id, s FROM ${t} ORDER BY id`)).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("streams 200k rows from an AsyncIterable without holding them", async () => {
    const conn = await open(httpUrl);
    const t = "chconn_ts_json_http_200k";
    await table(conn, t, "(n UInt32, s String) ENGINE = MergeTree ORDER BY n");
    const total = 200_000;
    const pad = "z".repeat(200); // ~42 MB of JSON in all
    gc();
    const base = process.memoryUsage().arrayBuffers;
    let peak = 0;
    async function* source(): AsyncGenerator<{ n: number; s: string }> {
      for (let n = 0; n < total; n++) {
        if (n % 10_000 === 0) {
          gc();
          peak = Math.max(peak, process.memoryUsage().arrayBuffers - base);
        }
        yield { n, s: `${n}${pad}` };
      }
    }
    await conn.insert(`INSERT INTO ${t}`, { format: "JSONEachRow", values: source() });
    expect(peak).toBeLessThan(32 * 1024 * 1024);
    expect(await rows(conn, `SELECT count(), uniqExact(n), max(n) FROM ${t}`)).toEqual([
      [200_000n, 200_000n, 199_999],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("maps a parse error on row N to ClickHouseError and stays usable", async () => {
    const conn = await open(httpUrl);
    const t = "chconn_ts_json_http_bad";
    await table(conn, t, "(id UInt32) ENGINE = MergeTree ORDER BY id");
    const e = await caught(
      conn.insert(`INSERT INTO ${t}`, {
        format: "JSONEachRow",
        values: [{ id: 1 }, { id: 2 }, { id: "nope" }],
      }),
    );
    expect(e).toBeInstanceOf(ClickHouseError);
    expect((e as ClickHouseError).code).toBe(27);
    expect((e as ClickHouseError).message).toContain("(at row 3)");
    expect(conn.state).toBe("idle");
    expect(await rows(conn, `SELECT count() FROM ${t}`)).toEqual([[0n]]);
    // An unknown key is an error too (input_format_skip_unknown_fields is 0).
    const unknown = await caught(
      conn.insert(`INSERT INTO ${t}`, { format: "JSONEachRow", values: [{ id: 1, zz: 2 }] }),
    );
    expect(unknown).toBeInstanceOf(ClickHouseError);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("rejects a value JSON cannot carry mid-stream, inserting nothing", async () => {
    const conn = await open(httpUrl);
    const t = "chconn_ts_json_http_badvalue";
    await table(conn, t, "(id UInt32, s String) ENGINE = MergeTree ORDER BY id");
    async function* source(): AsyncGenerator<object> {
      for (let id = 0; id < 5000; id++) yield { id, s: "x".repeat(100) };
      yield { id: 5000, s: new Map() };
    }
    const e = await caught(
      conn.insert(`INSERT INTO ${t}`, { format: "JSONEachRow", values: source() }),
    );
    expect(e).toBeInstanceOf(RangeError);
    expect((e as Error).message).toContain("values[5000].s");
    expect(conn.state).toBe("idle");
    expect(await rows(conn, `SELECT count() FROM ${t}`)).toEqual([[0n]]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("rejects VALUES or another FORMAT before sending", async () => {
    const conn = await open(httpUrl);
    for (const sql of ["INSERT INTO t VALUES", "INSERT INTO t FORMAT Native"]) {
      const e = await caught(conn.insert(sql, { format: "JSONEachRow", values: [] }));
      expect(e).toBeInstanceOf(RangeError);
    }
    expect(conn.state).toBe("idle");
  });
});

describe("JSONEachRow insert over TCP (integration)", () => {
  it("inserts in-memory values as inline query data", async () => {
    const conn = await open(tcpUrl);
    const t = "chconn_ts_json_tcp_nested";
    await table(conn, t, NESTED);
    await conn.insert(
      `INSERT INTO ${t}`,
      { format: "JSONEachRow", values: NESTED_ROWS },
      DATE_SETTINGS,
    );
    await checkNested(conn, t);
    await conn.insert(`INSERT INTO ${t} (id, t)`, {
      format: "JSONEachRow",
      values: '{"id":5,"t":"2024-01-01 00:00:00"}',
    });
    expect(await rows(conn, `SELECT count() FROM ${t}`)).toEqual([[3n]]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("rejects an AsyncIterable: TCP cannot stream JSON", async () => {
    const conn = await open(tcpUrl);
    async function* source(): AsyncGenerator<object> {
      yield { id: 1 };
    }
    const e = await caught(
      conn.insert("INSERT INTO t", { format: "JSONEachRow", values: source() }),
    );
    expect(e).toBeInstanceOf(RangeError);
    expect((e as Error).message).toMatch(/HTTP transport/);
    expect(conn.state).toBe("idle");
  });

  it("inserts about 2 MB of in-memory rows at the default settings", async () => {
    const conn = await open(tcpUrl);
    const t = "chconn_ts_json_tcp_big";
    await table(conn, t, "(id UInt32, s String) ENGINE = MergeTree ORDER BY id");
    // ~2 MB of query text, far over the default max_query_size (256 KiB): only the SQL counts.
    const values = Array.from({ length: 10_000 }, (_, id) => ({ id, s: "€".repeat(60) }));
    await conn.insert(`INSERT INTO ${t}`, { format: "JSONEachRow", values });
    expect(await rows(conn, `SELECT count(), sum(length(s)) FROM ${t}`)).toEqual([
      [10_000n, 1_800_000n],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("maps a parse error to ClickHouseError and stays usable", async () => {
    const conn = await open(tcpUrl);
    const t = "chconn_ts_json_tcp_bad";
    await table(conn, t, "(id UInt32) ENGINE = MergeTree ORDER BY id");
    const e = await caught(
      conn.insert(`INSERT INTO ${t}`, {
        format: "JSONEachRow",
        values: [{ id: 1 }, { id: "nope" }],
      }),
    );
    expect(e).toBeInstanceOf(ClickHouseError);
    expect((e as ClickHouseError).message).toContain("(at row 2)");
    expect(conn.state).toBe("idle");
    expect(await rows(conn, `SELECT count() FROM ${t}`)).toEqual([[0n]]);
    // An unknown key is an error, as over HTTP (input_format_skip_unknown_fields is 0).
    const unknown = await caught(
      conn.insert(`INSERT INTO ${t}`, { format: "JSONEachRow", values: [{ id: 1, zz: 9 }] }),
    );
    expect(unknown).toBeInstanceOf(ClickHouseError);
    expect((unknown as ClickHouseError).message).toContain("zz");
    expect(await rows(conn, `SELECT count() FROM ${t}`)).toEqual([[0n]]);
    await conn.exec(`DROP TABLE ${t}`);
  });
});

describe.each([
  ["tcp", tcpUrl],
  ["http", httpUrl],
] as const)("JSONEachRow insert guard over %s (integration)", (_name, url) => {
  it("rejects a statement that takes no data before sending, creating nothing", async () => {
    const conn = await open(url);
    const t = "chconn_ts_json_guard";
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    const e = await caught(
      conn.insert(`CREATE TABLE ${t} (id UInt8) ENGINE = Memory`, {
        format: "JSONEachRow",
        values: [{ id: 1 }],
      }),
    );
    expect(e).toBeInstanceOf(RangeError);
    expect(conn.state).toBe("idle");
    expect(await rows(conn, `SELECT count() FROM system.tables WHERE name = '${t}'`)).toEqual([
      [0n],
    ]);
  });
});

describe("Pool.insert with JSONEachRow (integration)", () => {
  for (const [name, url] of [
    ["http", httpUrl],
    ["tcp", tcpUrl],
  ] as const) {
    it(`takes either form (${name})`, async () => {
      await using pool = createPool(url, { max: 2 });
      const t = `chconn_ts_json_pool_${name}`;
      await pool.exec(`DROP TABLE IF EXISTS ${t}`);
      await pool.exec(`CREATE TABLE ${t} (format String, values UInt8) ENGINE = Memory`);
      await pool.insert(`INSERT INTO ${t}`, {
        format: "JSONEachRow",
        values: [{ format: "json", values: 1 }],
      });
      // A columns record with columns named `format` and `values` is still a columns insert.
      const format = createColumn("String");
      format.append("native");
      const values = createColumn("UInt8");
      values.append(2);
      await pool.insert(`INSERT INTO ${t}`, { format, values });
      const out: unknown[][] = [];
      for await (const b of await pool.query(`SELECT format, values FROM ${t} ORDER BY values`)) {
        for (let i = 0; i < b.rows; i++) out.push(b.columns.map((c) => c.at(i)));
      }
      expect(out).toEqual([
        ["json", 1],
        ["native", 2],
      ]);
      await pool.exec(`DROP TABLE ${t}`);
    });
  }
});
