import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { createPool } from "../../src/client/pool.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { ConnectionClosedError } from "../../src/errors.js";
import type { SettingValue } from "../../src/protocol/settings.js";
import { TRANSPORTS, type TransportName, urlOf } from "./transports.js";

const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(transport: TransportName): Promise<Connection> {
  const conn = await connect(parseConnectionUrl(urlOf(transport)));
  conns.push(conn);
  return conn;
}

async function one(
  conn: Pick<Connection, "query">,
  sql: string,
  settings?: Record<string, SettingValue>,
): Promise<unknown> {
  let v: unknown;
  for await (const b of await conn.query(sql, settings === undefined ? {} : { settings })) {
    v ??= b.columns[0]?.at(0);
  }
  return v;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** Each kind of typed value the server parses from a setting's text. */
const TYPED: Record<string, SettingValue> = {
  // Not a common CPU count: the server's default max_threads is its CPU count (4 on CI runners).
  max_threads: 7,
  max_block_size: 1000n,
  use_uncompressed_cache: true,
  optimize_move_to_prewhere: false,
  max_memory_usage: "10G",
  join_algorithm: "hash",
  additional_table_filters: "{'t':'1'}",
  log_comment: 'a\'b\\c "d"',
};

describe.each(TRANSPORTS)("statement settings over %s (integration)", (transport) => {
  it("fails an unknown setting name with UNKNOWN_SETTING (115)", async () => {
    const conn = await open(transport);
    const err = await caught(one(conn, "SELECT 1", { max_threadz: 1 }));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(115);
  });

  it("sets a custom setting", async () => {
    const conn = await open(transport);
    expect(await one(conn, "SELECT getSetting('SQL_custom')", { SQL_custom: "x" })).toBe("x");
  });

  it("fails a value the server cannot parse, and the pool's next statement succeeds", async () => {
    await using pool = createPool(urlOf(transport), { max: 1 });
    for (const bad of [{ max_threads: "abc" }, { max_threadz: 1 }]) {
      const err = await caught(one(pool, "SELECT 1", bad));
      expect(err).toBeInstanceOf(ClickHouseError);
      expect(await one(pool, "SELECT 7")).toBe(7);
    }
  });
});

describe("a TCP connection after a setting error (integration)", () => {
  // 25.8 and 26.2 fail a value while reading the Query packet, then read the rest of it as the
  // next packet and never answer again; 26.3 and later close the connection (probed).
  it.each([{ max_threads: "abc" }, { max_threadz: 1 }])(
    "is closed at once, not reused: %o",
    async (bad) => {
      const conn = await open("tcp");
      expect(await caught(one(conn, "SELECT 1", bad))).toBeInstanceOf(ClickHouseError);
      expect(conn.state).toBe("closed");
      expect(await caught(one(conn, "SELECT 7"))).toBeInstanceOf(ConnectionClosedError);
    },
  );

  it("stays open after a syntax error with settings it already accepted, and closes on a new bad one", async () => {
    const conn = await open("tcp");
    expect(await one(conn, "SELECT 1", { max_threads: 2 })).toBe(1);
    expect(await caught(one(conn, "SELEC 1", { max_threads: 2 }))).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 7", { max_threads: 2 })).toBe(7);
    expect(await caught(one(conn, "SELECT 1", { max_threads: "abc" }))).toBeInstanceOf(
      ClickHouseError,
    );
    expect(conn.state).toBe("closed");
  });

  // 25.8 and 26.2 check the settings after the Query packet (READONLY here), then close.
  it("closes after READONLY first even with accepted settings, and the pool's next statement runs", async () => {
    await using pool = createPool(urlOf("tcp"), { max: 1 });
    const accepted = { max_threads: 7 };
    expect(await one(pool, "SELECT 1", accepted)).toBe(1);
    await pool.exec("SET readonly = 1");
    const err = await caught(one(pool, "SELECT 1", accepted));
    expect((err as ClickHouseError).code).toBe(164);
    expect(pool.stats.total).toBe(0); // closed, not given back
    expect(await one(pool, "SELECT 7")).toBe(7);
  });

  // A constraint violation (452) is checked at the same point as READONLY.
  it("closes after a constraint violation (452) first even with accepted settings, and the pool's next statement runs", async () => {
    const admin = await open("tcp");
    const profile = "chconn_ts_max_threads";
    await admin.exec(`CREATE SETTINGS PROFILE IF NOT EXISTS ${profile} SETTINGS max_threads MAX 1`);
    try {
      await using pool = createPool(urlOf("tcp"), { max: 1 });
      const accepted = { max_threads: 7 };
      expect(await one(pool, "SELECT 1", accepted)).toBe(1);
      await pool.exec(`SET profile = '${profile}'`);
      const err = await caught(one(pool, "SELECT 1", accepted));
      expect((err as ClickHouseError).code).toBe(452);
      expect(pool.stats.total).toBe(0); // closed, not given back
      expect(await one(pool, "SELECT 7")).toBe(7);
    } finally {
      await admin.exec(`DROP SETTINGS PROFILE IF EXISTS ${profile}`);
    }
  });

  it("stays open after a server error before any packet of a statement without settings", async () => {
    const conn = await open("tcp");
    expect(await caught(one(conn, "SELEC 1"))).toBeInstanceOf(ClickHouseError);
    expect(conn.state).toBe("idle");
    expect(await one(conn, "SELECT 7")).toBe(7);
  });
});

describe("typed settings over TCP and HTTP (integration)", () => {
  it.each(Object.entries(TYPED))("%s applies the same value", async (name, value) => {
    const sql = `SELECT getSetting('${name}')`;
    const [tcp, http] = await Promise.all([
      open("tcp").then((c) => one(c, sql, { [name]: value })),
      open("http").then((c) => one(c, sql, { [name]: value })),
    ]);
    expect(tcp).toEqual(http);
    // And it applied: not the server's default.
    expect(tcp).not.toEqual(await open("tcp").then((c) => one(c, sql)));
  });

  it("an unparseable value fails with the same server error on both", async () => {
    const bad = { max_threads: "abc" };
    const [tcp, http] = await Promise.all([
      open("tcp").then((c) => caught(one(c, "SELECT 1", bad))),
      open("http").then((c) => caught(one(c, "SELECT 1", bad))),
    ]);
    expect(tcp).toBeInstanceOf(ClickHouseError);
    expect(http).toBeInstanceOf(ClickHouseError);
    expect((tcp as ClickHouseError).code).toBe((http as ClickHouseError).code);
  });
});
