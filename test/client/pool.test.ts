import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import type { ConnectionState } from "../../src/client/connection.js";
import { Pool } from "../../src/client/pool.js";
import { ConnectionClosedError, PoolClosedError, PoolTimeoutError } from "../../src/errors.js";

/** Stands in for a Connection: a state, close(), and statements the test settles by hand. */
class FakeConn {
  private current: ConnectionState = "idle";
  /** The peer closed the socket (as `Connection.state` reports it: closed unless busy). */
  transportClosed = false;
  closes = 0;
  get state(): ConnectionState {
    if (this.transportClosed && this.current === "idle") this.current = "closed";
    return this.current;
  }
  set state(s: ConnectionState) {
    this.current = s;
  }
  constructor(readonly id: number) {}
  async close(): Promise<void> {
    this.closes++;
    this.state = "closed";
  }
  async exec(): Promise<void> {}
  async ping(): Promise<void> {}
  async insert(): Promise<void> {}
  /** A result whose statement ends when the test calls `end()`. */
  async query(): Promise<{ finished: Promise<void>; end: () => void }> {
    this.state = "busy";
    let end!: () => void;
    const finished = new Promise<void>((r) => {
      end = () => {
        if (this.state === "busy") this.state = "idle";
        r();
      };
    });
    return { finished, end };
  }
  async insertStream(): Promise<{ finished: Promise<void>; end: () => void }> {
    return this.query();
  }
}

interface Harness {
  pool: Pool;
  conns: FakeConn[];
  /** Pending connect attempts, oldest first: resolve or reject them by hand. */
  attempts: { resolve: () => void; reject: (e: unknown) => void }[];
}

function harness(
  opts: { max?: number; acquireTimeoutMs?: number; idleTimeoutMs?: number } = {},
  manual = false,
): Harness {
  const conns: FakeConn[] = [];
  const attempts: Harness["attempts"] = [];
  const factory = (): Promise<Connection> => {
    const c = new FakeConn(conns.length);
    conns.push(c);
    const conn = c as unknown as Connection;
    if (!manual) return Promise.resolve(conn);
    return new Promise<Connection>((resolve, reject) => {
      attempts.push({ resolve: () => resolve(conn), reject });
    });
  };
  return { pool: Pool.create(factory, opts), conns, attempts };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Pool", () => {
  it("creates connections lazily and reuses a released one", async () => {
    const { pool, conns } = harness();
    expect(pool.stats).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
    const a = await pool.acquire();
    expect(conns).toHaveLength(1);
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    a.release();
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    const b = await pool.acquire();
    expect(conns).toHaveLength(1);
    b.release();
    await pool.close();
  });

  it("respects max and serves waiters in FIFO order", async () => {
    const { pool, conns } = harness({ max: 2 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    const order: number[] = [];
    const waits = [1, 2, 3].map((n) =>
      pool.acquire().then((c) => {
        order.push(n);
        return c;
      }),
    );
    await flush();
    expect(conns).toHaveLength(2);
    expect(pool.stats).toEqual({ total: 2, idle: 0, inUse: 2, pending: 3 });
    a.release();
    const w1 = await waits[0];
    b.release();
    const w2 = await waits[1];
    w1?.release();
    const w3 = await waits[2];
    expect(order).toEqual([1, 2, 3]);
    expect(conns).toHaveLength(2);
    w2?.release();
    w3?.release();
    await pool.close();
  });

  it("times out an acquire with PoolTimeoutError; the timed-out waiter never gets a connection", async () => {
    vi.useFakeTimers();
    const { pool } = harness({ max: 1, acquireTimeoutMs: 100 });
    const a = await pool.acquire();
    const late = caught(pool.acquire());
    const next = caught(pool.acquire());
    await vi.advanceTimersByTimeAsync(99);
    expect(pool.stats.pending).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await late).toBeInstanceOf(PoolTimeoutError);
    expect(await next).toBeInstanceOf(PoolTimeoutError);
    expect(pool.stats.pending).toBe(0);
    const fresh = pool.acquire();
    a.release();
    const b = await fresh;
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    b.release();
    await pool.close();
  });

  it("rejects an aborted acquire with the signal's reason", async () => {
    const { pool } = harness({ max: 1 });
    const a = await pool.acquire();
    const ac = new AbortController();
    const p = caught(pool.acquire({ signal: ac.signal }));
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await p).toBe(reason);
    expect(pool.stats.pending).toBe(0);
    expect(await caught(pool.acquire({ signal: AbortSignal.abort(reason) }))).toBe(reason);
    a.release();
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    await pool.close();
  });

  it("discards a connection that is closed at release and frees its slot", async () => {
    const { pool, conns } = harness({ max: 1 });
    const a = await pool.acquire();
    const waiting = pool.acquire();
    await conns[0]?.close();
    a.release();
    const b = await waiting;
    expect(conns).toHaveLength(2);
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    b.release();
    await pool.close();
  });

  it("discards idle connections whose transport closed and lends a fresh one", async () => {
    const { pool, conns } = harness();
    const a = await pool.acquire();
    const b = await pool.acquire();
    a.release();
    b.release();
    for (const c of conns) c.transportClosed = true;
    const c = await pool.acquire();
    expect(conns).toHaveLength(3);
    expect(conns[0]?.closes).toBe(1);
    expect(conns[1]?.closes).toBe(1);
    expect(c.state).toBe("idle");
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    c.release();
    await pool.close();
  });

  it("discards a connection whose transport closed before its release", async () => {
    const { pool, conns } = harness();
    const a = await pool.acquire();
    (conns[0] as FakeConn).transportClosed = true;
    a.release();
    expect(conns[0]?.state).toBe("closed");
    expect(pool.stats).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
    await pool.close();
  });

  it("validates max and the timeouts", () => {
    const create = (o: Record<string, number>) => () => harness(o);
    for (const max of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(create({ max })).toThrow(RangeError);
    }
    for (const key of ["acquireTimeoutMs", "idleTimeoutMs"]) {
      for (const v of [0, -1, Number.NaN, -Infinity, 2 ** 31]) {
        expect(create({ [key]: v })).toThrow(RangeError);
      }
      for (const v of [1, 2 ** 31 - 1, Infinity]) expect(create({ [key]: v })).not.toThrow();
    }
  });

  it("acquireTimeoutMs Infinity waits without a timer", async () => {
    vi.useFakeTimers();
    const { pool } = harness({ max: 1, acquireTimeoutMs: Infinity });
    const a = await pool.acquire();
    let settled = false;
    const waiting = pool.acquire().finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    a.release();
    (await waiting).release();
    await pool.close();
  });

  it("idleTimeoutMs Infinity never reaps", async () => {
    vi.useFakeTimers();
    const { pool, conns } = harness({ idleTimeoutMs: Infinity });
    (await pool.acquire()).release();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 ** 31);
    expect(conns[0]?.state).toBe("idle");
    await pool.close();
  });

  it("closes and discards a connection still busy at release", async () => {
    const { pool, conns } = harness();
    const a = await pool.acquire();
    await a.query("SELECT 1");
    a.release();
    expect(conns[0]?.state).toBe("closed");
    expect(pool.stats).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
    await pool.close();
  });

  it("makes release idempotent and a released handle refuse statements", async () => {
    const { pool } = harness({ max: 1 });
    const a = await pool.acquire();
    a.release();
    const b = await pool.acquire();
    a.release(); // a stale second release must not return b's connection
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    expect(a.state).toBe("closed");
    await expect(a.query("SELECT 1")).rejects.toThrow(ConnectionClosedError);
    await expect(a.exec("SELECT 1")).rejects.toThrow(ConnectionClosedError);
    await expect(a.insertStream("INSERT INTO t VALUES")).rejects.toThrow(ConnectionClosedError);
    await expect(a.ping()).rejects.toThrow(ConnectionClosedError);
    expect(b.state).toBe("idle");
    await b[Symbol.asyncDispose]();
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    await pool.close();
  });

  it("a failed connect rejects only the acquire that triggered it and frees the slot", async () => {
    const { pool, attempts } = harness({ max: 1 }, true);
    const first = caught(pool.acquire());
    const second = pool.acquire();
    await flush();
    expect(attempts).toHaveLength(1);
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 0, pending: 2 });
    const err = new Error("ECONNREFUSED");
    attempts[0]?.reject(err);
    expect(await first).toBe(err);
    await flush();
    expect(attempts).toHaveLength(2);
    attempts[1]?.resolve();
    const c = await second;
    expect(pool.stats).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    c.release();
    await pool.close();
  });

  it("closes idle connections older than idleTimeoutMs with one timer", async () => {
    vi.useFakeTimers();
    const { pool, conns } = harness({ idleTimeoutMs: 1000 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    a.release();
    await vi.advanceTimersByTimeAsync(500);
    b.release();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(conns[0]?.state).toBe("closed");
    expect(conns[1]?.state).toBe("idle");
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    await vi.advanceTimersByTimeAsync(500);
    expect(conns[1]?.state).toBe("closed");
    expect(pool.stats).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
    expect(vi.getTimerCount()).toBe(0);
    await pool.close();
  });

  it("close rejects waiters and closes in-use connections on release", async () => {
    const { pool, conns } = harness({ max: 1 });
    const a = await pool.acquire();
    const waiting = caught(pool.acquire());
    await pool.close();
    expect(await waiting).toBeInstanceOf(PoolClosedError);
    expect(conns[0]?.state).toBe("idle");
    a.release();
    expect(conns[0]?.state).toBe("closed");
    expect(pool.stats).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
    expect(await caught(pool.acquire())).toBeInstanceOf(PoolClosedError);
    await pool.close(); // idempotent
  });

  it("close closes the idle connections", async () => {
    const { pool, conns } = harness();
    (await pool.acquire()).release();
    await pool.close();
    expect(conns[0]?.state).toBe("closed");
    expect(pool.stats).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
  });

  it("closes a connection that finishes connecting after close", async () => {
    const { pool, attempts, conns } = harness({}, true);
    const p = caught(pool.acquire());
    await flush();
    await pool[Symbol.asyncDispose]();
    expect(await p).toBeInstanceOf(PoolClosedError);
    attempts[0]?.resolve();
    await flush();
    expect(conns[0]?.state).toBe("closed");
    expect(pool.stats.total).toBe(0);
  });

  it("query and insertStream release when the statement finishes; exec releases at once", async () => {
    const { pool } = harness({ max: 1 });
    const res = (await pool.query("SELECT 1")) as unknown as { end: () => void };
    expect(pool.stats.inUse).toBe(1);
    res.end();
    await flush();
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    const s = (await pool.insertStream("INSERT INTO t VALUES")) as unknown as {
      end: () => void;
    };
    expect(pool.stats.inUse).toBe(1);
    s.end();
    await flush();
    expect(pool.stats.idle).toBe(1);
    await pool.exec("SELECT 1");
    await pool.ping();
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    await pool.close();
  });

  it("releases when query itself rejects", async () => {
    const { pool, conns } = harness({ max: 1 });
    const c = await pool.acquire();
    c.release();
    const err = new Error("boom");
    vi.spyOn(conns[0] as FakeConn, "query").mockRejectedValueOnce(err);
    expect(await caught(pool.query("SELECT 1"))).toBe(err);
    expect(pool.stats).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    await pool.close();
  });
});
