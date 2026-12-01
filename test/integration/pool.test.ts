import { describe, expect, it } from "vitest";
import { createPool, type Pool } from "../../src/client/pool.js";
import { createColumn } from "../../src/columns/factory.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { PoolClosedError } from "../../src/errors.js";
import { appendColumns, TRANSPORTS, urlOf } from "./transports.js";

async function firstValue(pool: Pool, sql: string): Promise<unknown> {
  let v: unknown;
  for await (const b of await pool.query(sql)) v ??= b.columns[0]?.at(0);
  return v;
}

describe.each(TRANSPORTS)("Pool over %s (integration)", (transport) => {
  const url = urlOf(transport);

  it("runs 50 concurrent queries on at most 4 connections", async () => {
    await using pool = createPool(url, { max: 4 });
    let peak = 0;
    const got = await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const v = await firstValue(pool, `SELECT ${i} + 1`);
        peak = Math.max(peak, pool.stats.total);
        return v;
      }),
    );
    expect(got).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(peak).toBeLessThanOrEqual(4);
    expect(pool.stats.total).toBeLessThanOrEqual(4);
    expect(pool.stats.inUse).toBe(0);
    expect(pool.stats.pending).toBe(0);
  });

  it("await using closes every connection", async () => {
    let outer: Pool | undefined;
    {
      await using pool = createPool(url);
      outer = pool;
      await pool.exec("SELECT 1");
      const held = await pool.acquire();
      const other = await pool.acquire();
      other.release();
      expect(pool.stats).toEqual({ total: 2, idle: 1, inUse: 1, pending: 0 });
      held.release();
    }
    expect(outer.stats).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
    await expect(outer.acquire()).rejects.toBeInstanceOf(PoolClosedError);
  });

  it("serves the next query on the same connection after breaking out early", async () => {
    await using pool = createPool(url, { max: 1 });
    const res = await pool.query("SELECT number FROM numbers(1000000)", {
      settings: { max_block_size: 1000 },
    });
    for await (const _ of res) break;
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    expect(await firstValue(pool, "SELECT 42")).toBe(42);
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
  });

  it("returns the connection to idle after a ClickHouseError", async () => {
    await using pool = createPool(url, { max: 1 });
    // The exception arrives before or after the header: query() or the iteration rejects.
    const err = await firstValue(pool, "SELECT throwIf(1)").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClickHouseError);
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    expect(await firstValue(pool, "SELECT 7")).toBe(7);
  });

  it("a connection the server closed after a bad setting value is not reused", async () => {
    // Over TCP the server fails while reading the statement, then closes the connection (26.3 and
    // later) or stops answering (25.8, 26.2): chconn closes it.
    const bad = { settings: { max_threads: "abc" } };
    await using pool = createPool(url, { max: 1 });
    await expect(pool.exec("SELECT 1", bad)).rejects.toBeInstanceOf(ClickHouseError);
    expect(await firstValue(pool, "SELECT 7")).toBe(7);
    // A statement already waiting for the connection.
    const [failed, value] = await Promise.allSettled([
      pool.exec("SELECT 1", bad),
      firstValue(pool, "SELECT 8"),
    ]);
    expect(failed.status === "rejected" && failed.reason).toBeInstanceOf(ClickHouseError);
    expect(value).toEqual({ status: "fulfilled", value: 8 });
  });

  it("keeps a connection a server error left usable", async () => {
    await using pool = createPool(url, { max: 1 });
    const a = await pool.acquire();
    const conn = a.connection;
    await expect(a.exec("SELECT throwIf(1)")).rejects.toBeInstanceOf(ClickHouseError);
    a.release();
    await using b = await pool.acquire();
    expect(b.connection).toBe(conn);
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
  });

  it("releases a pooled insert stream once it ends", async () => {
    await using pool = createPool(url, { max: 1 });
    const table = `pool_insert_${Date.now()}`;
    await pool.exec(`CREATE TABLE ${table} (n UInt8) ENGINE = Memory`);
    try {
      // Untyped appends over TCP, `into` over HTTP.
      const s = await pool.insertStream(
        transport === "tcp" ? `INSERT INTO ${table} VALUES` : `INSERT INTO ${table} (n) VALUES`,
        appendColumns(transport, "UInt8"),
      );
      expect(pool.stats.inUse).toBe(1);
      s.append(1);
      s.append(2);
      await s.end();
      expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
      expect(await firstValue(pool, `SELECT sum(n) FROM ${table}`)).toBe(3n);
    } finally {
      await pool.exec(`DROP TABLE ${table}`);
    }
  });

  it("inserts with the documented forms: INSERT INTO t (cols), INSERT INTO t, SETTINGS, VALUES", async () => {
    await using pool = createPool(url, { max: 1 });
    await pool.exec("DROP TABLE IF EXISTS chconn_ts_pool_insert_forms");
    await pool.exec(
      "CREATE TABLE chconn_ts_pool_insert_forms (id UInt64, name String) ENGINE = Memory",
    );
    const cols = (id: bigint) => {
      const i = createColumn("UInt64");
      const n = createColumn("String");
      i.append(id);
      n.append(`n${id}`);
      return { id: i, name: n };
    };
    await pool.insert("INSERT INTO chconn_ts_pool_insert_forms (id, name)", cols(1n));
    await pool.insert("INSERT INTO chconn_ts_pool_insert_forms", cols(2n));
    await pool.insert("INSERT INTO chconn_ts_pool_insert_forms (id, name);", cols(3n));
    await pool.insert(
      "INSERT INTO chconn_ts_pool_insert_forms SETTINGS async_insert = 0",
      cols(4n),
    );
    await pool.insert("INSERT INTO chconn_ts_pool_insert_forms VALUES", cols(5n));
    await pool.insert("INSERT INTO chconn_ts_pool_insert_forms FORMAT Native", cols(6n));
    {
      // Untyped appends over TCP, `into` over HTTP.
      await using s = await pool.insertStream(
        "INSERT INTO chconn_ts_pool_insert_forms (id, name)",
        appendColumns(transport, "UInt64", "String"),
      );
      s.append(7n, "n7");
      await s.end();
    }
    const ids: unknown[] = [];
    for await (const b of await pool.query(
      "SELECT id, name FROM chconn_ts_pool_insert_forms ORDER BY id",
    )) {
      for (let r = 0; r < b.rows; r++) ids.push([b.columns[0]?.at(r), b.columns[1]?.at(r)]);
    }
    expect(ids).toEqual([1n, 2n, 3n, 4n, 5n, 6n, 7n].map((i) => [i, `n${i}`]));
    await pool.exec("DROP TABLE chconn_ts_pool_insert_forms");
  });
});
