import type { Pool, PooledConnection } from "../client/pool.js";
import { PoolClosedError } from "../errors.js";
import { ABORTED, parseError } from "./error.js";

/** TCP: a pooled connection lent to one statement; `done()` (idempotent) gives it back. */
export interface Lease {
  readonly conn: PooledConnection;
  readonly done: () => void;
  /**
   * `done()` gives the connection back only once `p` has settled: for a read that runs on the
   * connection but outlives the statement's own wait for it (a shared read whose caller gave up).
   */
  readonly deferRelease: (p: Promise<unknown>) => void;
  /** The connection is a session's. */
  readonly session: boolean;
}

/** A Lease whose `done()` calls `release` once, after the promises passed to `deferRelease`. */
export function makeLease(conn: PooledConnection, session: boolean, release: () => void): Lease {
  let after: Promise<unknown> | undefined;
  let done = false;
  return {
    conn,
    session,
    deferRelease: (p) => {
      after = after === undefined ? p : Promise.allSettled([after, p]);
    },
    done: () => {
      if (done) return;
      done = true;
      if (after === undefined) release();
      else void after.then(release, release);
    },
  };
}

/** TCP: a session's pinned connection, and the end of the last statement queued on it. */
interface Session {
  conn: PooledConnection | undefined;
  tail: Promise<void>;
  /** Statements running or waiting on it: while any, it is never ended. */
  users: number;
  lastUsed: number;
  /** Ends it once idle for its `session_timeout`. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The server's default `session_timeout`, in seconds. */
const SESSION_TIMEOUT_S = 60;

/**
 * The server's default `max_session_timeout`, in seconds: a server configuration value no query
 * can read.
 */
const MAX_SESSION_TIMEOUT_S = 3600;

/**
 * How long a session lives idle after a statement, in milliseconds, from the statement's
 * `session_timeout` setting (as text). As the server: checked only with a session, a whole number
 * of seconds up to its maximum.
 */
export function sessionTimeoutMs(sessionId: string, sessionTimeout: string | undefined): number {
  if (sessionId === "" || sessionTimeout === undefined) return SESSION_TIMEOUT_S * 1000;
  // As the server: a UInt32, with an optional leading +.
  if (!/^\+?\d+$/.test(sessionTimeout) || BigInt(sessionTimeout) > 0xffffffffn) {
    throw sessionTimeoutError(`Invalid session timeout: '${sessionTimeout}'`);
  }
  if (Number(sessionTimeout) > MAX_SESSION_TIMEOUT_S) {
    throw sessionTimeoutError(
      `Session timeout '${sessionTimeout}' is larger than max_session_timeout: ${MAX_SESSION_TIMEOUT_S}. Maximum session timeout could be modified in configuration file`,
    );
  }
  return Number(sessionTimeout) * 1000;
}

/** The server's error for a `session_timeout` it refuses, as the official client parses it. */
function sessionTimeoutError(message: string): Error {
  return parseError(`Code: 374. DB::Exception: ${message}. (INVALID_SESSION_TIMEOUT)`);
}

/**
 * TCP: the connection pinned to each session ID: a session runs one statement
 * at a time. It ends (its connection is closed) once idle for its `session_timeout`, or, least
 * recently used first, when a statement needs a connection the pool cannot open.
 */
export class TcpSessions {
  readonly #pool: Pick<Pool, "acquire" | "stats">;
  /** `request_timeout`: bounds the wait for a session's earlier statements. */
  readonly #requestTimeout: number;
  readonly #sessions = new Map<string, Session>();
  /** Aborted by `close()`: ends the waits for a session's earlier statements. */
  readonly #closing = new AbortController();

  constructor(pool: Pick<Pool, "acquire" | "stats">, requestTimeout: number) {
    this.#pool = pool;
    this.#requestTimeout = requestTimeout;
  }

  /**
   * The connection pinned to `sessionId` (opened on first use, and again if it has closed), once
   * the session's earlier statements have given it back; that wait rejects on abort or after
   * `request_timeout`. After the statement, the session ends once idle for `sessionTimeoutMs`.
   */
  async lease(
    sessionId: string,
    sessionTimeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<Lease> {
    const opts = signal === undefined ? {} : { signal };
    let session = this.#sessions.get(sessionId);
    if (session === undefined) {
      session = {
        conn: undefined,
        tail: Promise.resolve(),
        users: 0,
        lastUsed: Date.now(),
        timer: undefined,
      };
      this.#sessions.set(sessionId, session);
    }
    const s = session;
    clearTimeout(s.timer);
    s.users++;
    const previous = s.tail;
    let unlock = (): void => {};
    s.tail = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      s.users--;
      s.lastUsed = Date.now();
      unlock();
      if (s.users === 0) this.#idle(sessionId, s, sessionTimeoutMs);
      this.#makeRoom();
    };
    try {
      await this.#turn(previous, signal);
    } catch (e) {
      // The lock passes on only once the earlier statements are done.
      void previous.then(release);
      throw e;
    }
    try {
      if (s.conn?.state === "closed") {
        s.conn.release();
        s.conn = undefined;
      }
      s.conn ??= await this.acquire(opts);
    } catch (e) {
      release();
      throw e;
    }
    return makeLease(s.conn, true, release);
  }

  /** `pool.acquire`, ending idle sessions first when it would wait for a connection otherwise. */
  acquire(opts: { signal?: AbortSignal }): Promise<PooledConnection> {
    const conn = this.#pool.acquire(opts);
    this.#makeRoom();
    return conn;
  }

  /** Ends the waits for a session's earlier statements and closes every session's connection. */
  async close(): Promise<void> {
    this.#closing.abort();
    await Promise.all(
      [...this.#sessions.values()].map((s) => {
        clearTimeout(s.timer);
        return s.conn?.close();
      }),
    );
  }

  /**
   * While statements wait for a connection the pool cannot open (it is full), ends the least
   * recently used idle session, which frees its connection's slot.
   */
  #makeRoom(): void {
    for (;;) {
      const { total, idle, inUse, pending } = this.#pool.stats;
      // Waiters beyond the connections being opened for them.
      if (pending <= total - idle - inUse) return;
      let lru: [string, Session] | undefined;
      for (const entry of this.#sessions) {
        const s = entry[1];
        if (s.users > 0 || s.conn === undefined) continue;
        if (lru === undefined || s.lastUsed < lru[1].lastUsed) lru = entry;
      }
      if (lru === undefined) return;
      this.#endSession(...lru);
    }
  }

  /** A session with no statement: ended after `ms`, at once when it has no connection. */
  #idle(sessionId: string, s: Session, ms: number): void {
    if (s.conn === undefined) {
      if (this.#sessions.get(sessionId) === s) this.#sessions.delete(sessionId);
      return;
    }
    s.timer = setTimeout(() => {
      if (s.users === 0) this.#endSession(sessionId, s);
    }, ms);
    (s.timer as { unref?: () => void }).unref?.();
  }

  /**
   * Ends a session: its connection is closed (the server session with it, as when an HTTP
   * session expires) and its slot freed at once.
   */
  #endSession(sessionId: string, s: Session): void {
    clearTimeout(s.timer);
    if (this.#sessions.get(sessionId) === s) this.#sessions.delete(sessionId);
    const conn = s.conn;
    s.conn = undefined;
    if (conn === undefined) return;
    // Closed before the release, so the pool does not lend it again.
    if (conn.state !== "closed") void conn.connection.close();
    conn.release();
  }

  /**
   * Waits for `previous` (a session's earlier statements). Rejects with `The user aborted a
   * request.` when `signal` aborts, with `Timeout error.` after `request_timeout`, with
   * PoolClosedError (as a statement waiting for a pooled connection) once `close()` was called.
   */
  #turn(previous: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    const ms = this.#requestTimeout;
    const closing = this.#closing.signal;
    return new Promise<void>((resolve, reject) => {
      const finish = (e?: Error): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        closing.removeEventListener("abort", onClose);
        if (e === undefined) resolve();
        else reject(e);
      };
      const onAbort = (): void => finish(new Error(ABORTED));
      const onClose = (): void => finish(new PoolClosedError());
      const timer =
        ms > 0 && ms < 2 ** 31
          ? setTimeout(() => finish(new Error("Timeout error.")), ms)
          : undefined;
      if (closing.aborted) return onClose();
      signal?.addEventListener("abort", onAbort, { once: true });
      closing.addEventListener("abort", onClose, { once: true });
      void previous.then(() => finish());
    });
  }
}
