import { afterEach, describe, expect, inject, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { ConnectionBusyError, ConnectionClosedError } from "../../src/errors.js";
import { TRANSPORTS, urlOf } from "./transports.js";

const url = inject("chUrl");
const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(extra: Parameters<typeof connect>[0] = {}): Promise<Connection> {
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

describe("Connection (integration)", () => {
  it("connects and reads the server info", async () => {
    const conn = await open(url);
    expect(conn.serverInfo.name).toBe("ClickHouse");
    expect(conn.serverInfo.revision).toBeGreaterThanOrEqual(54464);
    expect(conn.revision).toBe(54464);
    expect(conn.state).toBe("idle");
  });

  it("connect() rejects with the abort reason, before or during the connect", async () => {
    const reason = new Error("early");
    expect(await caught(connect(url, { signal: AbortSignal.abort(reason) }))).toBe(reason);
    const ac = new AbortController();
    const p = caught(connect(url, { signal: ac.signal }));
    const late = new Error("late");
    ac.abort(late);
    expect(await p).toBe(late);
  });

  it("pings", async () => {
    const conn = await open();
    await conn.ping();
    await conn.ping();
    expect(conn.state).toBe("idle");
  });

  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`creates and drops a table (compression ${compression})`, async () => {
      const conn = await open({ compression });
      const table = `chconn_ts_exec_${compression}`;
      await conn.exec(`DROP TABLE IF EXISTS ${table}`);
      await conn.exec(`CREATE TABLE ${table} (id UInt64, s String) ENGINE = Memory`);
      await conn.exec(`INSERT INTO ${table} SELECT number, toString(number) FROM numbers(10)`);
      await conn.exec(`SELECT * FROM ${table}`);
      await conn.exec(`DROP TABLE ${table}`);
      await conn.ping();
    });
  }

  it("reports progress and profile events to the callbacks", async () => {
    const conn = await open({ compression: "lz4" });
    let progress = 0;
    let events = 0;
    await conn.exec("SELECT sum(number) FROM numbers(100000)", {
      onProgress: () => progress++,
      onProfileEvents: () => events++,
    });
    expect(progress).toBeGreaterThan(0);
    expect(events).toBeGreaterThan(0);
  });

  it("rejects a server exception with ClickHouseError and stays usable", async () => {
    const conn = await open();
    const err = await caught(conn.exec("SELECT throwIf(1)"));
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(395);
    expect((err as ClickHouseError).codeName).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
    expect(conn.state).toBe("idle");
    await conn.ping();
  });

  it("rejects a wrong password with code 516 and never echoes a password", async () => {
    const admin = await open();
    await admin.exec(
      "CREATE USER IF NOT EXISTS chconn_ts_pw IDENTIFIED WITH plaintext_password BY 'secret-pw'",
    );
    try {
      const err = await caught(open({ user: "chconn_ts_pw", password: "wrong-pw" }));
      expect(err).toBeInstanceOf(ClickHouseError);
      expect((err as ClickHouseError).code).toBe(516);
      const text = `${String(err)} ${(err as Error).stack ?? ""}`;
      expect(text).not.toContain("wrong-pw");
      expect(text).not.toContain("secret-pw");
      const ok = await open({ user: "chconn_ts_pw", password: "secret-pw" });
      await ok.ping();
    } finally {
      await admin.exec("DROP USER IF EXISTS chconn_ts_pw");
    }
  });

  it("A second statement on a busy connection throws ConnectionBusyError", async () => {
    const a = await open();
    const b = await open();
    const running = a.exec("SELECT sleep(0.5)");
    expect(a.state).toBe("busy");
    await expect(a.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionBusyError);
    await expect(a.ping()).rejects.toBeInstanceOf(ConnectionBusyError);
    await b.exec("SELECT 1"); // another connection is unaffected
    await running;
    expect(a.state).toBe("idle");
    await a.ping();
    await b.ping();
  });

  it("close() closes; later calls throw ConnectionClosedError", async () => {
    const conn = await open();
    await conn.close();
    expect(conn.state).toBe("closed");
    await expect(conn.ping()).rejects.toBeInstanceOf(ConnectionClosedError);
    await expect(conn.exec("SELECT 1")).rejects.toBeInstanceOf(ConnectionClosedError);
  });

  it("an aborted exec cancels the query and leaves the connection usable", async () => {
    const conn = await open({ compression: "lz4" });
    const ac = new AbortController();
    const p = conn.exec(
      "SELECT sleepEachRow(0.01) FROM numbers(100000) SETTINGS max_block_size=1",
      {
        signal: ac.signal,
      },
    );
    setTimeout(() => ac.abort(new Error("stop")), 100);
    await expect(p).rejects.toThrow("stop");
    expect(conn.state).toBe("idle");
    await conn.ping();
  });
});

describe.each(TRANSPORTS)("credentials a header cannot carry as is (%s)", (transport) => {
  // HTTP sends these in `Authorization: Basic` (UTF-8): beyond Latin-1, surrounding whitespace.
  // A Latin-1 password still goes in X-ClickHouse-Key.
  it.each([
    ["chconn_ts_pw_utf8", "pфw-secret"],
    ["chconn_ts_pw_space", " pw-secret "],
    ["chconn_ts_pw_latin1", "péw-secret"],
  ])("authenticates %s", async (user, password) => {
    const admin = await open();
    await admin.exec(
      `CREATE USER IF NOT EXISTS ${user} IDENTIFIED WITH plaintext_password BY '${password}'`,
    );
    try {
      const conn = await connect({ ...parseConnectionUrl(urlOf(transport)), user, password });
      conns.push(conn);
      await conn.exec("SELECT throwIf(currentUser() != {u:String})", { params: { u: user } });
      const err = await caught(
        connect({ ...parseConnectionUrl(urlOf(transport)), user, password: `${password}x` }),
      );
      expect((err as ClickHouseError).code).toBe(516);
      expect(`${String(err)} ${(err as Error).stack ?? ""}`).not.toContain(password);
    } finally {
      await admin.exec(`DROP USER IF EXISTS ${user}`);
    }
  });
});
