import { afterEach, describe, expect, inject, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { createPool } from "../../src/client/pool.js";
import type { QueryResult } from "../../src/client/query.js";
import { createColumn } from "../../src/columns/factory.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { ConnectionClosedError, MaxPendingBytesError } from "../../src/errors.js";
import type { Progress } from "../../src/protocol/server-packets.js";
import { TRANSPORTS, urlOf } from "./transports.js";
import { expectMidBodyError } from "./version-rules.js";

const url = inject("chHttpUrl");
const tcpUrl = inject("chUrl");
const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(extra: string | ConnectOptions = {}): Promise<Connection> {
  const conn = await connect(
    typeof extra === "string" ? extra : { ...parseConnectionUrl(url), ...extra },
  );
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

/** Every row of every yielded block, as arrays of values. */
async function rows(res: QueryResult): Promise<unknown[][]> {
  const out: unknown[][] = [];
  for await (const b of res) {
    for (let i = 0; i < b.rows; i++) out.push(b.columns.map((c) => c.at(i)));
  }
  return out;
}

async function one(conn: Connection, sql: string): Promise<unknown> {
  const r = await rows(await conn.query(sql));
  return r[0]?.[0];
}

/** Polls (over its own connection) until no query with this id runs; returns the time taken. */
async function waitGone(queryId: string, withinMs: number): Promise<number> {
  const probe = await open();
  const t = Date.now();
  for (;;) {
    const n = await one(
      probe,
      `SELECT count() FROM system.processes WHERE query_id = '${queryId}'`,
    );
    if (n === 0n) return Date.now() - t;
    if (Date.now() - t > withinMs) throw new Error(`query ${queryId} still running`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("HttpConnection.query (integration)", () => {
  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`decodes every block into \`into\` (compression ${compression})`, async () => {
      const conn = await open({ compression });
      const n = createColumn("UInt64");
      const s = createColumn("String");
      const res = await conn.query("SELECT number, toString(number) FROM numbers(25)", {
        into: [n, s],
        settings: { max_block_size: 10 },
      });
      let blocks = 0;
      const seen: bigint[] = [];
      for await (const b of res) {
        blocks++;
        expect(b.columns[0]).toBe(n);
        expect(b.columns[1]).toBe(s);
        for (let i = 0; i < b.rows; i++) {
          seen.push(n.at(i) as bigint);
          expect(s.at(i)).toBe(String(n.at(i)));
        }
      }
      expect(blocks).toBeGreaterThanOrEqual(3);
      expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => BigInt(i)));
    });
  }

  it("applies connection and statement settings", async () => {
    const conn = await open({ settings: { max_threads: 3 } });
    expect(String(await one(conn, "SELECT getSetting('max_threads')"))).toBe("3");
    const res = await conn.query("SELECT toString(getSetting('max_threads'))", {
      settings: { max_threads: 2 },
    });
    expect(await rows(res)).toEqual([["2"]]);
  });

  // The summary is the X-ClickHouse-Summary header, as of when the server sent the
  // response headers, so it covers the whole query only when the result fit in its buffer.
  it("splits a result by max_block_size and reports the summary once", async () => {
    const conn = await open();
    const progress: Progress[] = [];
    const logs: unknown[] = [];
    const res = await conn.query("SELECT number FROM numbers(10000)", {
      settings: { max_block_size: 1000, send_logs_level: "trace" },
      onProgress: (p) => progress.push(p),
      onLog: (b) => logs.push(b),
      onProfileEvents: (b) => logs.push(b),
    });
    let blocks = 0;
    let total = 0;
    for await (const b of res) {
      blocks++;
      total += b.rows;
    }
    expect(blocks).toBeGreaterThanOrEqual(10);
    expect(total).toBe(10000);
    expect(progress).toHaveLength(1);
    expect(progress[0]?.readRows).toBeGreaterThan(0n);
    expect(progress[0]?.totalRowsToRead).toBe(10000n);
    expect(progress[0]?.totalBytesToRead).toBe(0n); // not in the header
    expect(logs).toEqual([]);

    const summed: Progress[] = [];
    const sum = await conn.query("SELECT sum(number) FROM numbers(10000)", {
      onProgress: (p) => summed.push(p),
    });
    expect(await rows(sum)).toEqual([[49995000n]]);
    expect(summed).toHaveLength(1);
    expect(summed[0]?.readRows).toBe(10000n);
  });

  it("exec() reports the summary once", async () => {
    const conn = await open();
    const progress: Progress[] = [];
    await conn.exec("SELECT number FROM numbers(1000)", { onProgress: (p) => progress.push(p) });
    expect(progress).toHaveLength(1);
    expect(progress[0]?.readRows).toBe(1000n);
  });

  it("gives an empty, finished result for DDL and other statements", async () => {
    const conn = await open();
    for (const sql of [
      "DROP TABLE IF EXISTS chconn_ts_http_query_none",
      "SET max_threads = 1",
      "SYSTEM FLUSH LOGS",
    ]) {
      const res = await conn.query(sql);
      expect(res.columns).toEqual([]);
      expect(await rows(res)).toEqual([]);
      expect(conn.state).toBe("idle");
    }
    expect(await one(conn, "SELECT 1;")).toBe(1);
  });

  it("rejects a FORMAT other than Native from the response, cancels it and stays usable", async () => {
    const conn = await open();
    for (const sql of [
      "SELECT 1 FORMAT JSON",
      "SELECT 1 format TabSeparated;",
      "SELECT 1 FORMAT JSON SETTINGS max_threads = 1",
    ]) {
      const err = await caught(conn.query(sql));
      expect(err).toBeInstanceOf(RangeError);
      expect(String(err)).toMatch(/reads results as Native, not FORMAT/);
      expect(conn.state).toBe("idle");
    }
    const queryId = `chconn_ts_http_json_${Date.now()}`;
    expect(
      await caught(conn.query("SELECT number FROM numbers(1000000000) FORMAT JSON", { queryId })),
    ).toBeInstanceOf(RangeError);
    expect(conn.state).toBe("idle");
    expect(await waitGone(queryId, 5000)).toBeLessThan(5000);
    expect(await rows(await conn.query("SELECT 5 FORMAT Native"))).toEqual([[5]]);
    expect(await rows(await conn.query("SELECT 6 FORMAT native"))).toEqual([[6]]);
  });

  it("runs SQL that mentions format outside a FORMAT clause", async () => {
    const conn = await open();
    const t = "chconn_ts_http_format_col";
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (format String) ENGINE = Memory`);
    await conn.exec(`INSERT INTO ${t} VALUES ('a'), ('b')`);
    expect(await rows(await conn.query(`SELECT format FROM ${t} ORDER BY format DESC`))).toEqual([
      ["b"],
      ["a"],
    ]);
    expect(await rows(await conn.query("SELECT 1 -- output format CSV"))).toEqual([[1]]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("rejects a server error before the body with ClickHouseError and stays usable", async () => {
    const conn = await open();
    const err = await caught(conn.query("SELECT * FROM chconn_ts_http_no_such_table"));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(60);
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 1")).toBe(1);
  });

  describe("A server exception after blocks were streamed", () => {
    for (const compression of ["none", "lz4", "zstd"] as const) {
      for (const [label, sql] of [
        ["throwIf", "SELECT throwIf(number = 50000) FROM numbers(100000)"],
        // Wide rows, so even the compressed reply is past the server's buffer (status 200 sent).
        [
          "wide rows",
          "SELECT number, randomPrintableASCII(50) AS s, throwIf(number = 50000) FROM numbers(100000)",
        ],
      ] as const) {
        it(`${label}: blocks, then ClickHouseError 395 as over TCP (compression ${compression})`, async () => {
          const settings = { max_block_size: 1000 };
          const tcp = await open({ ...parseConnectionUrl(tcpUrl), compression });
          const tcpErr = await caught(tcp.query(sql, { settings }).then(rows));

          const conn = await open({ compression });
          let blocks = 0;
          const err = await caught(
            (async () => {
              const res = await conn.query(sql, { settings });
              for await (const b of res) {
                expect(b.rows).toBeGreaterThan(0);
                blocks++;
              }
            })(),
          );
          if (expectMidBodyError(err)) {
            expect(err.codeName).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
            expect(err.message).toBe((tcpErr as ClickHouseError).message);
          }
          if (label === "wide rows" || compression === "none") {
            expect(blocks).toBeGreaterThan(0);
          }
          expect(blocks).toBeLessThanOrEqual(50);
          expect(conn.state).toBe("idle");
          expect(await one(conn, "SELECT 1")).toBe(1);
        });
      }
    }
  });

  describe("Leaving a result mid-stream stops the server query", () => {
    const sql = "SELECT number FROM numbers(1000000000)";
    for (const compression of ["none", "lz4", "zstd"] as const) {
      it(`break (compression ${compression})`, async () => {
        const conn = await open({ compression });
        const queryId = `chconn_ts_http_break_${compression}_${Date.now()}`;
        const res = await conn.query(sql, { queryId, settings: { max_block_size: 1000 } });
        for await (const b of res) {
          expect(b.rows).toBeGreaterThan(0);
          break;
        }
        expect(conn.state).toBe("idle");
        expect(await waitGone(queryId, 5000)).toBeLessThan(5000);
        expect(await one(conn, "SELECT 7")).toBe(7);
      });
    }

    it("abort", async () => {
      const conn = await open();
      const queryId = `chconn_ts_http_abort_${Date.now()}`;
      const ac = new AbortController();
      const res = await conn.query(sql, { queryId, signal: ac.signal });
      const reason = new Error("stop");
      let blocks = 0;
      const err = await caught(
        (async () => {
          for await (const _ of res) if (++blocks === 2) ac.abort(reason);
        })(),
      );
      expect(err).toBe(reason);
      expect(conn.state).toBe("idle");
      expect(await waitGone(queryId, 5000)).toBeLessThan(5000);
      expect(await one(conn, "SELECT 8")).toBe(8);
    });

    it("dispose", async () => {
      const conn = await open();
      const queryId = `chconn_ts_http_dispose_${Date.now()}`;
      {
        await using res = await conn.query(sql, { queryId });
        expect(res.columns).toEqual([{ name: "number", type: "UInt64" }]);
      }
      expect(conn.state).toBe("idle");
      expect(await waitGone(queryId, 5000)).toBeLessThan(5000);
      expect(await one(conn, "SELECT 9")).toBe(9);
    });
  });

  it("close() during a result rejects the iteration and closes", async () => {
    const conn = await open();
    const res = await conn.query("SELECT number FROM numbers(1000000000)");
    const it = res[Symbol.asyncIterator]();
    await it.next();
    await conn.close();
    expect(conn.state).toBe("closed");
    await expect(it.next()).rejects.toBeInstanceOf(ConnectionClosedError);
  });
});

describe.each(TRANSPORTS)("MaxPendingBytes over %s (integration)", (transport) => {
  const CAP = 1 << 20;
  /** One row, one String of `n` (a multiple of 1024) x's: a single block over `n` bytes. */
  const xs = (n: number): string => `SELECT repeat(repeat('x', 1024), ${n / 1024})`;

  for (const compression of ["none", "lz4", "zstd"] as const) {
    const options = { ...parseConnectionUrl(urlOf(transport)), maxPendingBytes: CAP, compression };

    it(`a block over the cap rejects with MaxPendingBytesError and frees the connection (compression ${compression})`, async () => {
      await using pool = createPool(options, { max: 1 });
      // Far over the cap: only the first MiB or so is ever buffered. Over HTTP query() itself
      // rejects, as it reads the first block for the header.
      const err = await caught(pool.query(xs(16 * CAP)).then(rows));
      expect(err).toBeInstanceOf(MaxPendingBytesError);
      expect(await rows(await pool.query("SELECT 1"))).toEqual([[1]]);
      expect(pool.stats.inUse).toBe(0);
    });

    it(`a block just under the cap succeeds (compression ${compression})`, async () => {
      await using pool = createPool(options, { max: 1 });
      const got = await rows(await pool.query(xs(CAP - 4096)));
      expect(got).toEqual([["x".repeat(CAP - 4096)]]);
    });

    it(`a block over the cap that arrives in one chunk or frame rejects (compression ${compression})`, async () => {
      // 900 KiB fits one LZ4 frame over HTTP (max_compress_block_size is 1 MiB), so the decoder
      // never holds an incomplete block over the cap.
      await using pool = createPool({ ...options, maxPendingBytes: 256 * 1024 }, { max: 1 });
      const err = await caught(pool.query(xs(900 * 1024)).then(rows));
      expect(err).toBeInstanceOf(MaxPendingBytesError);
      expect(await rows(await pool.query("SELECT 1"))).toEqual([[1]]);
    });
  }

  it("without the option a block over 1 MiB succeeds (the 256 MiB default)", async () => {
    await using pool = createPool(urlOf(transport), { max: 1 });
    const got = await rows(await pool.query(xs(2 * CAP)));
    expect(got).toEqual([["x".repeat(2 * CAP)]]);
  });
});
