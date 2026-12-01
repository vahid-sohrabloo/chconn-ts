import { Readable } from "node:stream";
import type { ClickHouseClient as OfficialClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ClickHouseClient, ClickHouseError } from "../../../src/compat/index.js";
import { compareJson, compat, official } from "./harness.js";

type Client = ClickHouseClient | OfficialClient;
type InsertArgs = Parameters<ClickHouseClient["insert"]>[0];

const COLUMNS = "id UInt32, s String, arr Array(UInt8), d Nullable(Float64)";
const ROWS = [
  { id: 1, s: 'a"\\\n', arr: [1, 2], d: 1.5 },
  { id: 2, s: "ü", arr: [], d: null },
];
const COMPACT = ROWS.map((r) => [r.id, r.s, r.arr, r.d]);

let admin: OfficialClient;
let n = 0;

beforeAll(() => {
  admin = official();
});
afterAll(async () => {
  await admin.close();
});

async function caught(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

const fields = (e: Error & { code?: unknown; type?: unknown }) => ({
  ctor: e.constructor.name,
  message: e.message,
  code: e.code,
  type: e.type,
});

/** A new table with `columns`. */
async function table(columns = COLUMNS): Promise<string> {
  const name = `compat_insert_${process.pid}_${n++}`;
  await admin.command({
    query: `CREATE TABLE ${name} (${columns}) ENGINE MergeTree ORDER BY tuple()`,
  });
  return name;
}

async function contents(name: string): Promise<unknown> {
  const rs = await admin.query({
    query: `SELECT * FROM ${name} ORDER BY ALL`,
    format: "JSONEachRow",
  });
  return rs.json();
}

/** The parts of a result that do not vary between runs. */
function stable(r: Awaited<ReturnType<ClickHouseClient["insert"]>>) {
  return {
    executed: r.executed,
    http_status_code: r.http_status_code,
    summary_keys: r.summary === undefined ? undefined : Object.keys(r.summary),
    written_rows: r.summary?.written_rows,
    query_id: typeof r.query_id,
  };
}

/**
 * Runs `make(table)` through both clients into twin tables; compares the results and the
 * tables' contents, and returns the compat table's contents.
 */
async function both(make: (table: string) => InsertArgs, columns = COLUMNS): Promise<unknown> {
  await using o = official();
  await using c = compat("http");
  const [to, tc] = [await table(columns), await table(columns)];
  const want = await o.insert(make(to) as never);
  const got = await c.insert(make(tc));
  expect(stable(got)).toEqual(stable(want));
  expect(Object.keys(got)).toEqual(Object.keys(want));
  const rows = await contents(tc);
  compareJson(rows, await contents(to));
  return rows;
}

/** Runs `make(table)` through both clients; both must reject the same way. */
async function bothFail(make: (table: string) => InsertArgs): Promise<Error> {
  await using o = official();
  await using c = compat("http");
  const [to, tc] = [await table(), await table()];
  const want = await caught(o.insert(make(to) as never));
  const got = await caught(c.insert(make(tc)));
  expect(fields(got)).toEqual(fields(want));
  compareJson(await contents(tc), await contents(to));
  return got;
}

describe("compat insert() over HTTP equals the official client", () => {
  it("JSONEachRow array", async () => {
    const rows = await both((table) => ({ table, values: ROWS, format: "JSONEachRow" }));
    expect(rows).toHaveLength(2);
  });

  it("JSONCompactEachRow (the default) array", async () => {
    expect(await both((table) => ({ table, values: COMPACT }))).toHaveLength(2);
  });

  it("JSON {meta, data} input", async () => {
    const values = {
      meta: [
        { name: "id", type: "UInt32" },
        { name: "s", type: "String" },
        { name: "arr", type: "Array(UInt8)" },
        { name: "d", type: "Nullable(Float64)" },
      ],
      data: ROWS,
    };
    expect(await both((table) => ({ table, values, format: "JSON" }))).toHaveLength(2);
  });

  it("JSONObjectEachRow", async () => {
    const values = { r1: ROWS[0], r2: ROWS[1] };
    expect(await both((table) => ({ table, values, format: "JSONObjectEachRow" }))).toHaveLength(2);
  });

  it("objectMode stream", async () => {
    const rows = await both((table) => ({
      table,
      values: Readable.from(Array.from({ length: 30000 }, (_, i) => ({ ...ROWS[0], id: i }))),
      format: "JSONEachRow",
    }));
    expect(rows).toHaveLength(30000);
  });

  it("CSV byte stream", async () => {
    const csv = '1,"a""b","[1,2]",1.5\n2,ü,"[]",\\N\n';
    const rows = await both((table) => ({
      table,
      values: Readable.from([Buffer.from(csv)], { objectMode: false }),
      format: "CSV",
    }));
    expect(rows).toHaveLength(2);
  });

  it("columns", async () => {
    const rows = await both((table) => ({
      table,
      values: [{ s: "x", id: 7 }],
      format: "JSONEachRow",
      columns: ["id", "s"],
    }));
    expect(rows).toEqual([{ id: 7, s: "x", arr: [], d: null }]);
  });

  it("except", async () => {
    const rows = await both((table) => ({
      table,
      values: [[7, "x"]],
      columns: { except: ["arr", "d"] },
    }));
    expect(rows).toEqual([{ id: 7, s: "x", arr: [], d: null }]);
  });

  it("settings, query_params and query_id", async () => {
    await using o = official();
    await using c = compat("http");
    const [to, tc] = [await table(), await table()];
    const make = (t: string): InsertArgs => ({
      table: "{tb:Identifier}",
      values: [[1, "a", [], null]],
      query_params: { tb: t },
      query_id: `qid_${t}`,
      clickhouse_settings: { insert_deduplicate: 0 },
    });
    const want = await o.insert(make(to) as never);
    const got = await c.insert(make(tc));
    expect(stable(got)).toEqual(stable(want));
    expect(got.query_id).toBe(`qid_${tc}`);
    expect(got.response_headers["x-clickhouse-query-id"]).toBe(`qid_${tc}`);
    expect(want.query_id).toBe(`qid_${to}`);
    const rows = await contents(tc);
    expect(rows).toHaveLength(1);
    compareJson(rows, await contents(to));
  });

  it("clickhouse_settings.query: the server runs it on the data, not the INSERT (documented)", async () => {
    const rows = await both((table) => ({
      table: "no_such_table",
      values: COMPACT,
      clickhouse_settings: {
        query: `INSERT INTO ${table} FORMAT JSONCompactEachRow`,
      },
    }));
    expect(rows).toHaveLength(2);
  });

  it("request compression", async () => {
    await using o = official({ compression: { request: true } });
    await using c = compat("http", { compression: { request: true } });
    const [to, tc] = [await table(), await table()];
    const values = () =>
      Readable.from(Array.from({ length: 1000 }, (_, i) => ({ ...ROWS[1], id: i })));
    await o.insert({ table: to, values: values(), format: "JSONEachRow" });
    await c.insert({ table: tc, values: values(), format: "JSONEachRow" });
    compareJson(await contents(tc), await contents(to));
  });

  it("request compression with { codec: 'zstd' }", async () => {
    const config = { compression: { request: { codec: "zstd" } } } as const;
    await using o = official(config);
    await using c = compat("http", config);
    const [to, tc] = [await table(), await table()];
    const values = () =>
      Readable.from(Array.from({ length: 1000 }, (_, i) => ({ ...ROWS[1], id: i })));
    await o.insert({ table: to, values: values(), format: "JSONEachRow" });
    await c.insert({ table: tc, values: values(), format: "JSONEachRow" });
    compareJson(await contents(tc), await contents(to));
  });

  it("empty array: not executed, no request", async () => {
    await using o = official();
    await using c = compat("http");
    const p = { table: "no_such_table", values: [] };
    const want = await o.insert(p);
    expect(await c.insert(p)).toStrictEqual(want);
    expect(want).toStrictEqual({ executed: false, query_id: "", response_headers: {} });
  });

  describe("errors", () => {
    it("objects in the default JSONCompactEachRow format: the same server error", async () => {
      const e = await bothFail((table) => ({ table, values: ROWS }));
      expect(e).toBeInstanceOf(ClickHouseError);
    });

    it("unknown table", async () => {
      await using c = compat("http");
      await using o = official();
      const e = await caught(c.insert({ table: "no_such_table_x", values: [[1]] }));
      const w = await caught(o.insert({ table: "no_such_table_x", values: [[1]] }));
      expect(fields(e)).toEqual(fields(w));
      expect((e as ClickHouseError).type).toBe("UNKNOWN_TABLE");
    });

    it("a validation error", async () => {
      await bothFail((table) => ({
        table,
        values: Readable.from([{ id: 1 }]),
        format: "CSV",
      }));
      await bothFail((table) => ({ table, values: "1,a" as never, format: "CSV" }));
      await bothFail((table) => ({ table, values: [[1]], format: "CSV" }));
    });

    it("the connection is reused after a server error", async () => {
      await using c = compat("http", { max_open_connections: 1 });
      const t = await table();
      await caught(c.insert({ table: t, values: ROWS }));
      await c.insert({ table: t, values: COMPACT });
      expect(await contents(t)).toHaveLength(2);
    });
  });

  describe("abort_signal", () => {
    it("aborted while the body is sent: The user aborted a request.", async () => {
      const run = async (cl: Client, t: string) => {
        const ac = new AbortController();
        let i = 0;
        const values = new Readable({
          objectMode: true,
          read() {
            // Rows trickle in and never end.
            setTimeout(() => this.push({ ...ROWS[0], id: i++ }), 5);
          },
        });
        setTimeout(() => ac.abort(), 200);
        const e = await caught(
          (cl as ClickHouseClient).insert({
            table: t,
            values,
            format: "JSONEachRow",
            abort_signal: ac.signal,
          }),
        );
        return { e, destroyed: values.destroyed };
      };
      await using o = official();
      await using c = compat("http", { max_open_connections: 1 });
      const [to, tc] = [await table(), await table()];
      const got = await run(c, tc);
      const want = await run(o, to);
      expect(fields(got.e)).toEqual(fields(want.e));
      expect(got.e.message).toBe("The user aborted a request.");
      expect(got.destroyed).toBe(true);
      compareJson(await contents(tc), await contents(to));
      // The connection was released.
      await c.insert({ table: tc, values: COMPACT });
      expect(await contents(tc)).toHaveLength(2);
    });

    it("already aborted: The user aborted a request. (documented: the official client ignores it)", async () => {
      await using c = compat("http");
      const t = await table();
      const e = await caught(
        c.insert({ table: t, values: COMPACT, abort_signal: AbortSignal.abort() }),
      );
      expect(e.message).toBe("The user aborted a request.");
      expect(await contents(t)).toEqual([]);
    });
  });
});
