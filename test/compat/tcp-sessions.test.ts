import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PooledConnection } from "../../src/client/pool.js";
import { ClickHouseError } from "../../src/compat/error.js";
import { makeLease, sessionTimeoutMs, TcpSessions } from "../../src/compat/tcp-sessions.js";
import { PoolClosedError } from "../../src/errors.js";

/** A pooled connection that records what is done to it. */
interface FakeConn {
  state: "idle" | "closed";
  connection: { close: ReturnType<typeof vi.fn> };
  release: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

/**
 * A pool whose `acquire` lends a new FakeConn each time (or fails, once per `fail()`), and whose
 * stats are the test's to set; a release drops one waiter (`pending`).
 */
function fakePool() {
  const conns: FakeConn[] = [];
  const stats = { total: 0, idle: 0, inUse: 0, pending: 0 };
  let failures = 0;
  const pool = {
    get stats() {
      return { ...stats };
    },
    acquire: vi.fn(async () => {
      if (failures > 0) {
        failures--;
        throw new Error("connect failed");
      }
      const conn: FakeConn = {
        state: "idle",
        connection: { close: vi.fn(async () => {}) },
        release: vi.fn(() => {
          if (stats.pending > 0) stats.pending--;
        }),
        close: vi.fn(async () => {}),
      };
      conns.push(conn);
      return conn as unknown as PooledConnection;
    }),
  };
  return { pool, conns, stats, fail: () => failures++ };
}

/** Whether `p` has settled, after the pending microtasks ran. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

describe("TcpSessions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a session runs one statement at a time, on its pinned connection", async () => {
    const { pool } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    const a = await sessions.lease("s", 60_000, undefined);
    const b = sessions.lease("s", 60_000, undefined);
    expect(await settled(b)).toBe(false);
    a.done();
    const lease = await b;
    expect(lease.conn).toBe(a.conn);
    expect(lease.session).toBe(true);
    expect(pool.acquire).toHaveBeenCalledTimes(1);
    lease.done();
  });

  it("different sessions run at once, each on its own connection", async () => {
    const { pool } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    const a = await sessions.lease("a", 60_000, undefined);
    const b = await sessions.lease("b", 60_000, undefined);
    expect(a.conn).not.toBe(b.conn);
    a.done();
    b.done();
  });

  it("an idle session ends after its session_timeout: its connection is closed and released", async () => {
    const { pool, conns } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    (await sessions.lease("s", 1000, undefined)).done();
    const conn = conns[0] as FakeConn;
    await vi.advanceTimersByTimeAsync(999);
    expect(conn.connection.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(conn.connection.close).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
    const next = await sessions.lease("s", 1000, undefined);
    expect(next.conn).not.toBe(conn);
    next.done();
  });

  it("a statement within the session_timeout keeps the session", async () => {
    const { pool, conns } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    (await sessions.lease("s", 1000, undefined)).done();
    await vi.advanceTimersByTimeAsync(500);
    (await sessions.lease("s", 1000, undefined)).done();
    await vi.advanceTimersByTimeAsync(999);
    expect(conns[0]?.connection.close).not.toHaveBeenCalled();
    expect(pool.acquire).toHaveBeenCalledTimes(1);
  });

  it("a pinned connection that closed is released and replaced", async () => {
    const { pool, conns } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    (await sessions.lease("s", 60_000, undefined)).done();
    const first = conns[0] as FakeConn;
    first.state = "closed";
    const lease = await sessions.lease("s", 60_000, undefined);
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(lease.conn).toBe(conns[1]);
    lease.done();
  });

  it("a failed acquire gives up the lock; the session without a connection is dropped", async () => {
    const { pool, fail } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    fail();
    await expect(sessions.lease("s", 60_000, undefined)).rejects.toThrow("connect failed");
    const lease = await sessions.lease("s", 60_000, undefined);
    expect(pool.acquire).toHaveBeenCalledTimes(2);
    lease.done();
  });

  it("the wait for the session rejects on abort, and the lock passes on after the holder", async () => {
    const { pool } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    const a = await sessions.lease("s", 60_000, undefined);
    const ac = new AbortController();
    const b = sessions.lease("s", 60_000, ac.signal);
    const c = sessions.lease("s", 60_000, undefined);
    ac.abort();
    await expect(b).rejects.toThrow("The user aborted a request.");
    expect(await settled(c)).toBe(false);
    a.done();
    (await c).done();
  });

  it("the wait for the session rejects with Timeout error. after request_timeout", async () => {
    const { pool } = fakePool();
    const sessions = new TcpSessions(pool, 100);
    const a = await sessions.lease("s", 60_000, undefined);
    const b = sessions.lease("s", 60_000, undefined);
    const caught = b.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(99);
    expect(await settled(b)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await caught).toMatchObject({ message: "Timeout error." });
    a.done();
  });

  it("close() rejects the waits with PoolClosedError and closes the sessions' connections", async () => {
    const { pool, conns } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    const a = await sessions.lease("a", 60_000, undefined);
    (await sessions.lease("b", 1000, undefined)).done();
    const waiting = sessions.lease("a", 60_000, undefined);
    const caught = waiting.catch((e: unknown) => e);
    await sessions.close();
    expect(await caught).toBeInstanceOf(PoolClosedError);
    expect(conns[0]?.close).toHaveBeenCalledTimes(1);
    expect(conns[1]?.close).toHaveBeenCalledTimes(1);
    // The idle session's timer was cleared: it does not end the session again.
    await vi.advanceTimersByTimeAsync(1000);
    expect(conns[1]?.connection.close).not.toHaveBeenCalled();
    await expect(sessions.lease("c", 60_000, undefined)).rejects.toBeInstanceOf(PoolClosedError);
    a.done();
  });

  it("acquire() ends the least recently used idle session while the pool is full", async () => {
    const { pool, conns, stats } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    (await sessions.lease("old", 60_000, undefined)).done();
    vi.setSystemTime(10);
    (await sessions.lease("new", 60_000, undefined)).done();
    const busy = await sessions.lease("busy", 60_000, undefined);
    Object.assign(stats, { total: 3, idle: 0, inUse: 3, pending: 1 });
    const lease = sessions.acquire({});
    expect(conns[0]?.connection.close).toHaveBeenCalledTimes(1);
    expect(conns[0]?.release).toHaveBeenCalledTimes(1);
    expect(conns[1]?.connection.close).not.toHaveBeenCalled();
    expect(conns[2]?.connection.close).not.toHaveBeenCalled();
    await lease;
    busy.done();
  });

  it("acquire() ends no session while the pool can open a connection", async () => {
    const { pool, conns, stats } = fakePool();
    const sessions = new TcpSessions(pool, 0);
    (await sessions.lease("s", 60_000, undefined)).done();
    Object.assign(stats, { total: 2, idle: 0, inUse: 1, pending: 1 });
    await sessions.acquire({});
    expect(conns[0]?.connection.close).not.toHaveBeenCalled();
  });
});

describe("makeLease", () => {
  it("done() releases once", () => {
    const release = vi.fn();
    const lease = makeLease({} as PooledConnection, false, release);
    lease.done();
    lease.done();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("done() releases only once the deferred promises settle", async () => {
    const release = vi.fn();
    const lease = makeLease({} as PooledConnection, false, release);
    let finish = (): void => {};
    lease.deferRelease(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    lease.deferRelease(Promise.reject(new Error("x")));
    lease.done();
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  });
});

describe("sessionTimeoutMs", () => {
  it("is the server's default without a session or a session_timeout", () => {
    expect(sessionTimeoutMs("", undefined)).toBe(60_000);
    expect(sessionTimeoutMs("", "abc")).toBe(60_000);
    expect(sessionTimeoutMs("s", undefined)).toBe(60_000);
  });

  it("takes whole seconds up to max_session_timeout, as the server", () => {
    expect(sessionTimeoutMs("s", "0")).toBe(0);
    expect(sessionTimeoutMs("s", "+5")).toBe(5000);
    expect(sessionTimeoutMs("s", "3600")).toBe(3_600_000);
  });

  it("refuses other values with the server's error", () => {
    for (const value of ["abc", "-1", "1.5", "", "4294967296"]) {
      const e = (() => {
        try {
          sessionTimeoutMs("s", value);
        } catch (err) {
          return err;
        }
      })();
      expect(e, value).toBeInstanceOf(ClickHouseError);
      expect(e).toMatchObject({
        code: "374",
        type: "INVALID_SESSION_TIMEOUT",
        message: `Invalid session timeout: '${value}'. `,
      });
    }
    for (const value of ["3601", "100000", "4294967295"]) {
      expect(() => sessionTimeoutMs("s", value), value).toThrow(
        `Session timeout '${value}' is larger than max_session_timeout: 3600.`,
      );
    }
  });
});
