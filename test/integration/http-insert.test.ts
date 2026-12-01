import { randomBytes } from "node:crypto";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, inject, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import type { InsertStream } from "../../src/client/insert.js";
import type { Column } from "../../src/columns/column.js";
import { createColumn } from "../../src/columns/factory.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import type { Progress } from "../../src/protocol/server-packets.js";

const url = inject("chHttpUrl");
const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(extra: ConnectOptions = {}): Promise<Connection> {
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

async function one(conn: Connection, sql: string): Promise<unknown> {
  return (await rows(conn, sql))[0]?.[0];
}

function col(type: string, values: unknown[]): Column<unknown> {
  const c = createColumn(type);
  for (const v of values) c.append(v);
  return c;
}

/** Data blocks the stream has sent (internal counter). */
const sent = (s: InsertStream): number => (s as unknown as { dataPackets: number }).dataPackets;

async function table(conn: Connection, name: string, ddl: string): Promise<void> {
  await conn.exec(`DROP TABLE IF EXISTS ${name}`);
  await conn.exec(`CREATE TABLE ${name} ${ddl}`, {
    settings: { allow_suspicious_low_cardinality_types: 1, flatten_nested: 0 },
  });
}

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

describe("HttpConnection.insert (integration)", () => {
  it("inserts nothing for an empty insert or a 0-row write, and reports the summary", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_http_insert_empty", "(a UInt8) ENGINE = Memory");
    await conn.insert("INSERT INTO chconn_ts_http_insert_empty", { a: createColumn("UInt8") });
    const s = await conn.insertStream("INSERT INTO chconn_ts_http_insert_empty");
    await s.write({ a: createColumn("UInt8") });
    await s.end();
    expect(sent(s)).toBe(0);
    expect(await one(conn, "SELECT count() FROM chconn_ts_http_insert_empty")).toBe(0n);
    const progress: Progress[] = [];
    await conn.insert(
      "INSERT INTO chconn_ts_http_insert_empty",
      { a: col("UInt8", [1, 2]) },
      { onProgress: (p) => progress.push(p) },
    );
    expect(progress.map((p) => p.writtenRows)).toEqual([2n]);
    await conn.exec("DROP TABLE chconn_ts_http_insert_empty");
  });

  it("rejects a wrong type or an unknown column with ClickHouseError and stays usable", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_http_insert_bad", "(id UInt64, s String) ENGINE = Memory");
    const sql = "INSERT INTO chconn_ts_http_insert_bad";
    for (const columns of [
      { id: col("Array(UInt8)", [[1]]), s: col("String", ["a"]) },
      { id: col("String", ["x"]), s: col("String", ["a"]) },
      { id: col("UInt64", [1n]), s: col("String", ["a"]), nope: col("UInt8", [1]) },
    ]) {
      const err = await caught(conn.insert(sql, columns));
      expect(err).toBeInstanceOf(ClickHouseError);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    }
    // Unequal lengths are caught before sending.
    const s = await conn.insertStream(sql);
    expect(
      await caught(s.write({ id: col("UInt64", [1n, 2n]), s: col("String", ["a"]) })),
    ).toBeInstanceOf(RangeError);
    expect(sent(s)).toBe(0);
    await s[Symbol.asyncDispose]();
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT count() FROM chconn_ts_http_insert_bad")).toBe(0n);
    await conn.exec("DROP TABLE chconn_ts_http_insert_bad");
  });

  // The server matches the columns by name; one left out gets its default (TCP
  // rejects it before sending, in insert.test.ts).
  it("fills a column left out with its default", async () => {
    const conn = await open();
    await table(
      conn,
      "chconn_ts_http_insert_default",
      "(id UInt64, s String DEFAULT 'dflt', n UInt8) ENGINE = Memory",
    );
    await conn.insert("INSERT INTO chconn_ts_http_insert_default", { id: col("UInt64", [1n]) });
    expect(await rows(conn, "SELECT id, s, n FROM chconn_ts_http_insert_default")).toEqual([
      [1n, "dflt", 0],
    ]);
    await conn.exec("DROP TABLE chconn_ts_http_insert_default");
  });

  it("rejects an unknown table with ClickHouseError and stays usable", async () => {
    const conn = await open();
    const err = await caught(
      conn.insert("INSERT INTO chconn_ts_http_no_such_table", { a: col("UInt8", [1]) }),
    );
    expect(err).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 1")).toBe(1);
  });

  it("refuses a FORMAT other than Native before sending", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_http_insert_fmt", "(a UInt8) ENGINE = Memory");
    const err = await caught(conn.insertStream("INSERT INTO chconn_ts_http_insert_fmt FORMAT CSV"));
    expect(err).toBeInstanceOf(RangeError);
    expect(conn.state).toBe("idle");
    await conn.insert("INSERT INTO chconn_ts_http_insert_fmt format native", {
      a: col("UInt8", [1]),
    });
    expect(await one(conn, "SELECT count() FROM chconn_ts_http_insert_fmt")).toBe(1n);
    await conn.exec("DROP TABLE chconn_ts_http_insert_fmt");
  });

  it("throws RangeError for an untyped append", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_http_insert_untyped", "(n UInt8) ENGINE = Memory");
    const s = await conn.insertStream("INSERT INTO chconn_ts_http_insert_untyped");
    expect(() => s.append(1)).toThrow(
      new RangeError("untyped append needs the TCP transport or `into` columns"),
    );
    await s.end();
    expect(await one(conn, "SELECT count() FROM chconn_ts_http_insert_untyped")).toBe(0n);
    await conn.exec("DROP TABLE chconn_ts_http_insert_untyped");
  });

  it("streams appended rows into `into` columns named by the column list", async () => {
    const conn = await open();
    await table(conn, "chconn_ts_http_insert_into", "(s String, n UInt64) ENGINE = Memory");
    const n = createColumn("UInt64");
    const str = createColumn("String");
    const s = await conn.insertStream("INSERT INTO chconn_ts_http_insert_into (n, s)", {
      into: [n, str],
      blockRows: 50_000,
    });
    for (let i = 0; i < 200_000; i++) s.append(BigInt(i), `r${i}`);
    await s.flush();
    expect(n.length).toBe(0); // sent blocks reset the `into` columns
    await s.end();
    expect(sent(s)).toBe(4);
    expect(
      await rows(
        conn,
        "SELECT count(), sum(n), countIf(s = concat('r', toString(n))) FROM chconn_ts_http_insert_into",
      ),
    ).toEqual([[200_000n, 19_999_900_000n, 200_000n]]);
    await conn.exec("DROP TABLE chconn_ts_http_insert_into");
  });

  it("needs a column list matching `into`", async () => {
    const conn = await open();
    const into = [createColumn("UInt64")];
    for (const sql of ["INSERT INTO t", "INSERT INTO t (a, b)"]) {
      expect(await caught(conn.insertStream(sql, { into }))).toBeInstanceOf(RangeError);
      expect(conn.state).toBe("idle");
    }
  });

  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`streams 70 MiB of strings in bounded memory (compression ${compression})`, async () => {
      const conn = await open({ compression });
      const t = `chconn_ts_http_insert_big_${compression}`;
      await table(conn, t, "(n UInt32, s String) ENGINE = Null");
      const n = createColumn("UInt32");
      const str = createColumn("String");
      const rowsTotal = 70 * 1024;
      // Incompressible, so the blocks are as large with lz4 as without.
      const value = () => randomBytes(750).toString("base64");
      gc();
      const base = process.memoryUsage();
      let peakAb = 0;
      let peakRss = 0;
      // Collected first: garbage blocks waiting for a GC are not memory the stream holds.
      const sample = () => {
        gc();
        const m = process.memoryUsage();
        peakAb = Math.max(peakAb, m.arrayBuffers - base.arrayBuffers);
        peakRss = Math.max(peakRss, m.rss - base.rss);
      };
      const progress: Progress[] = [];
      {
        const s = await conn.insertStream(`INSERT INTO ${t} (n, s)`, {
          into: [n, str],
          blockRows: 1024,
          onProgress: (p) => progress.push(p),
        });
        for (let i = 0; i < rowsTotal; i++) {
          // A block is queued here: sample while it waits, and once the socket has taken it.
          if (!s.append(i, value())) {
            sample();
            await s.flush();
            sample();
          }
        }
        await s.end();
        expect(sent(s)).toBe(70);
      }
      expect(peakAb).toBeLessThan(32 * 1024 * 1024);
      // rss also counts the heap and the code: a loose check that 70 MiB were never held.
      expect(peakRss).toBeLessThan(64 * 1024 * 1024);
      expect(progress.map((p) => p.writtenRows)).toEqual([BigInt(rowsTotal)]);
      await conn.exec(`DROP TABLE ${t}`);
    });
  }

  it("counts every row of a large streamed insert", async () => {
    const conn = await open({ compression: "lz4" });
    const t = "chconn_ts_http_insert_count";
    await table(conn, t, "(n UInt32, s String) ENGINE = MergeTree ORDER BY n");
    const s = await conn.insertStream(`INSERT INTO ${t} (n, s)`, {
      into: [createColumn("UInt32"), createColumn("String")],
      blockRows: 4096,
    });
    const pad = "y".repeat(1000);
    let bytes = 0;
    for (let i = 0; i < 70 * 1024; i++) {
      const v = `${i}${pad}`;
      bytes += v.length;
      if (!s.append(i, v)) await s.flush();
    }
    await s.end();
    expect(await rows(conn, `SELECT count(), sum(length(s)) FROM ${t}`)).toEqual([
      [71_680n, BigInt(bytes)],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("rejects with the reason on an abort mid-stream, commits nothing and stays usable", async () => {
    const conn = await open({ compression: "lz4" });
    await table(conn, "chconn_ts_http_insert_abort", "(n UInt64) ENGINE = MergeTree ORDER BY n");
    const ac = new AbortController();
    const s = await conn.insertStream("INSERT INTO chconn_ts_http_insert_abort (n)", {
      signal: ac.signal,
      into: [createColumn("UInt64")],
      blockRows: 50_000,
    });
    // Below the server's squashing threshold (min_insert_block_size_rows): see InsertStream.
    for (let i = 0; i < 200_000; i++) if (!s.append(BigInt(i))) await s.flush();
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await caught(s.end())).toBe(reason);
    expect(() => s.append(1n)).toThrow(reason);
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT count() FROM chconn_ts_http_insert_abort")).toBe(0n);
    await new Promise((r) => setTimeout(r, 500));
    expect(await one(conn, "SELECT count() FROM chconn_ts_http_insert_abort")).toBe(0n);
    await conn.exec("DROP TABLE chconn_ts_http_insert_abort");
  });
});
