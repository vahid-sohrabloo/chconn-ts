import type { Column } from "../columns/column.js";
import { ConnectionClosedError, PoolClosedError, PoolTimeoutError } from "../errors.js";
import type { ServerInfo } from "../protocol/hello.js";
import type { Connection } from "./channel.js";
import { type ConnectOptions, parseConnectionUrl, resolveOptions, timeoutMs } from "./config.js";
import { type ConnectionState, connect, type StatementOptions } from "./connection.js";
import { HttpConnection } from "./http-connection.js";
import type { InsertStream, InsertStreamOptions } from "./insert.js";
import type { JsonEachRowInsert } from "./json-rows.js";
import type { QueryOptions, QueryResult } from "./query.js";

export interface PoolOptions {
  /** Most connections at once: idle, in use and connecting. Default 10. */
  max?: number;
  /**
   * How long `acquire` waits before rejecting with PoolTimeoutError: 1 to 2^31-1, or Infinity
   * to wait forever. Default 30000.
   */
  acquireTimeoutMs?: number;
  /**
   * Idle connections unused for this long are closed: 1 to 2^31-1, or Infinity to never close
   * them. Default 60000.
   */
  idleTimeoutMs?: number;
}

/**
 * Creates a pool. Connections are opened lazily, on demand, up to `max`, over the URL's transport
 * (`http://` and `https://` open HttpConnections, each with its own keep-alive agent). Invalid
 * options throw RangeError here.
 */
export function createPool(
  urlOrOptions: string | ConnectOptions,
  poolOptions: PoolOptions = {},
): Pool {
  const o = typeof urlOrOptions === "string" ? parseConnectionUrl(urlOrOptions) : urlOrOptions;
  const { transport } = resolveOptions(o); // validates now, not at the first connect
  return Pool.create(() => connect(o), poolOptions, transport);
}

interface Waiter {
  resolve(c: PooledConnection): void;
  reject(e: unknown): void;
  /** Clears the timer and the abort listener. */
  stop(): void;
  /** The connect this waiter started, while it runs. */
  attempt: { owner: Waiter | undefined } | undefined;
}

const signalOf = (opts: { signal?: AbortSignal }): { signal?: AbortSignal } =>
  opts.signal === undefined ? {} : { signal: opts.signal };

/**
 * A pool of connections. Waiters are served first in, first out. `query` and `insertStream` hold
 * their connection until the result or stream ends (iterated to its end, cancelled, disposed or
 * failed); `exec`, `insert` and `ping` release it when they settle.
 */
export class Pool implements AsyncDisposable {
  private readonly max: number;
  private readonly acquireTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  /** Oldest release first. */
  private readonly idle: { conn: Connection; since: number }[] = [];
  private readonly inUse = new Set<Connection>();
  private readonly waiters: Waiter[] = [];
  private connecting = 0;
  private reaper: ReturnType<typeof setTimeout> | undefined;
  private closing: Promise<void> | undefined;

  private constructor(
    private readonly factory: () => Promise<Connection>,
    opts: PoolOptions,
    /** The factory's transport, when known. */
    private readonly transport: "tcp" | "http" | undefined,
  ) {
    this.max = opts.max ?? 10;
    if (!(Number.isInteger(this.max) && this.max >= 1)) {
      throw new RangeError(`max must be an integer of at least 1, got ${this.max}`);
    }
    this.acquireTimeoutMs = timeoutMs("acquireTimeoutMs", opts.acquireTimeoutMs, 30_000);
    this.idleTimeoutMs = timeoutMs("idleTimeoutMs", opts.idleTimeoutMs, 60_000);
  }

  /** @internal `factory` opens one connection (over `transport`, when known). */
  static create(
    factory: () => Promise<Connection>,
    opts: PoolOptions = {},
    transport?: "tcp" | "http",
  ): Pool {
    return new Pool(factory, opts, transport);
  }

  get stats(): { total: number; idle: number; inUse: number; pending: number } {
    return {
      total: this.idle.length + this.inUse.size + this.connecting,
      idle: this.idle.length,
      inUse: this.inUse.size,
      pending: this.waiters.length,
    };
  }

  /**
   * Takes an idle connection, opens one (below `max`), or waits for a release. Rejects with
   * PoolTimeoutError after `acquireTimeoutMs`, with the abort reason when `signal` aborts, with
   * PoolClosedError once the pool is closed, or with the connect error of a connection opened
   * for this call. Release the connection (`release()` or `await using`) when done.
   */
  acquire(opts: { signal?: AbortSignal } = {}): Promise<PooledConnection> {
    if (this.closing !== undefined) return Promise.reject(new PoolClosedError());
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    // The most recently used first: older ones age out. One whose socket closed while idle is
    // dropped.
    for (let idle = this.idle.pop(); idle !== undefined; idle = this.idle.pop()) {
      if (idle.conn.state !== "idle") void idle.conn.close();
      else return Promise.resolve(this.lend(idle.conn));
    }
    return new Promise<PooledConnection>((resolve, reject) => {
      const onAbort = () => {
        this.remove(w);
        reject(signal?.reason);
      };
      const timer =
        this.acquireTimeoutMs === Number.POSITIVE_INFINITY
          ? undefined
          : setTimeout(() => {
              this.remove(w);
              reject(new PoolTimeoutError(this.acquireTimeoutMs));
            }, this.acquireTimeoutMs);
      const w: Waiter = {
        resolve,
        reject,
        stop: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        },
        attempt: undefined,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(w);
      this.fill();
    });
  }

  /** Runs `Connection.query` on a pooled connection, held until the result ends. */
  async query(sql: string, opts: QueryOptions = {}): Promise<QueryResult> {
    const c = await this.acquire(signalOf(opts));
    let res: QueryResult;
    try {
      res = await c.query(sql, opts);
    } catch (e) {
      c.release();
      throw e;
    }
    void res.finished.then(() => c.release());
    return res;
  }

  /** Runs `Connection.insertStream` on a pooled connection, held until the stream ends. */
  async insertStream(sql: string, opts: InsertStreamOptions = {}): Promise<InsertStream> {
    const c = await this.acquire(signalOf(opts));
    let s: InsertStream;
    try {
      s = await c.insertStream(sql, opts);
    } catch (e) {
      c.release();
      throw e;
    }
    void s.finished.then(() => c.release());
    return s;
  }

  /** Runs `Connection.insert` on a pooled connection. */
  insert(
    sql: string,
    columns: Record<string, Column<unknown>>,
    opts?: StatementOptions,
  ): Promise<void>;
  /** Runs `Connection.insert` (JSONEachRow) on a pooled connection. */
  insert(sql: string, data: JsonEachRowInsert, opts?: StatementOptions): Promise<void>;
  /** Runs `Connection.insert`, with either form of data, on a pooled connection. */
  insert(
    sql: string,
    data: Record<string, Column<unknown>> | JsonEachRowInsert,
    opts?: StatementOptions,
  ): Promise<void>;
  async insert(
    sql: string,
    data: Record<string, Column<unknown>> | JsonEachRowInsert,
    opts: StatementOptions = {},
  ): Promise<void> {
    const c = await this.acquire(signalOf(opts));
    try {
      await c.insert(sql, data, opts);
    } finally {
      c.release();
    }
  }

  /**
   * @internal Runs `fn` on a pooled HttpConnection, held until `release()` (idempotent), for a
   * result read after `fn` resolves. If `fn` rejects, the connection is released. Releasing a
   * connection whose statement still runs closes it (as `PooledConnection.release`). A pool of
   * another transport rejects with RangeError.
   */
  async holdHttp<T>(
    fn: (c: HttpConnection) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; release(): void }> {
    if (this.transport !== undefined && this.transport !== "http") {
      throw new RangeError("this needs a pool over the HTTP transport");
    }
    const c = await this.acquire(signal === undefined ? {} : { signal });
    try {
      const conn = c.connection;
      if (!(conn instanceof HttpConnection)) {
        throw new RangeError("this needs a pool over the HTTP transport");
      }
      return { value: await fn(conn), release: () => c.release() };
    } catch (e) {
      c.release();
      throw e;
    }
  }

  /** Runs `Connection.exec` on a pooled connection. */
  async exec(sql: string, opts: StatementOptions = {}): Promise<void> {
    const c = await this.acquire(signalOf(opts));
    try {
      await c.exec(sql, opts);
    } finally {
      c.release();
    }
  }

  /** Runs `Connection.ping` on a pooled connection. */
  async ping(opts: { signal?: AbortSignal } = {}): Promise<void> {
    const c = await this.acquire(signalOf(opts));
    try {
      await c.ping(opts);
    } finally {
      c.release();
    }
  }

  /**
   * Rejects pending acquires with PoolClosedError and closes the idle connections; connections in
   * use close when released. Idempotent; resolves once the idle connections are closed.
   */
  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private async shutdown(): Promise<void> {
    clearTimeout(this.reaper);
    this.reaper = undefined;
    for (const w of this.waiters.splice(0)) {
      this.drop(w);
      w.reject(new PoolClosedError());
    }
    await Promise.all(this.idle.splice(0).map(({ conn }) => conn.close()));
  }

  /**
   * @internal A connection comes back. Closed (also: its socket closed), still busy (a statement
   * was left running) or the pool closed: it is closed and its slot freed. Otherwise it goes to the first waiter, or idle.
   */
  giveBack(conn: Connection): void {
    this.inUse.delete(conn);
    if (this.closing !== undefined || conn.state !== "idle") {
      void conn.close();
      this.fill();
      return;
    }
    this.put(conn);
  }

  private lend(conn: Connection): PooledConnection {
    this.inUse.add(conn);
    return PooledConnection.create(this, conn);
  }

  /** An idle connection: to the first waiter, else to the idle list. */
  private put(conn: Connection): void {
    const w = this.waiters[0];
    if (w !== undefined) {
      this.remove(w);
      w.resolve(this.lend(conn));
      return;
    }
    this.idle.push({ conn, since: Date.now() });
    this.scheduleReap();
  }

  /** Opens connections for waiters that have none coming, while below `max`. */
  private fill(): void {
    if (this.closing !== undefined) return;
    for (const w of this.waiters) {
      if (this.idle.length + this.inUse.size + this.connecting >= this.max) return;
      if (w.attempt === undefined) this.open(w);
    }
  }

  /** Opens a connection for `owner`; it goes to the first waiter (FIFO), else idle. */
  private open(owner: Waiter): void {
    const attempt: { owner: Waiter | undefined } = { owner };
    owner.attempt = attempt;
    this.connecting++;
    this.factory().then(
      (conn) => {
        this.connecting--;
        this.detach(attempt);
        if (this.closing !== undefined) {
          void conn.close();
          return;
        }
        this.put(conn);
        this.fill();
      },
      (e: unknown) => {
        this.connecting--;
        const w = attempt.owner;
        if (w !== undefined) {
          this.remove(w);
          w.reject(e);
        }
        this.fill();
      },
    );
  }

  /** Takes `w` out of the queue: it will never be served. */
  private remove(w: Waiter): void {
    const i = this.waiters.indexOf(w);
    if (i >= 0) this.waiters.splice(i, 1);
    this.drop(w);
  }

  private drop(w: Waiter): void {
    w.stop();
    if (w.attempt !== undefined) this.detach(w.attempt);
  }

  private detach(attempt: { owner: Waiter | undefined }): void {
    if (attempt.owner !== undefined) attempt.owner.attempt = undefined;
    attempt.owner = undefined;
  }

  /** One timer for all idle connections, due when the oldest expires. */
  private scheduleReap(): void {
    const oldest = this.idle[0];
    if (this.reaper !== undefined || oldest === undefined) return;
    if (this.idleTimeoutMs === Number.POSITIVE_INFINITY) return;
    this.reaper = setTimeout(this.reap, oldest.since + this.idleTimeoutMs - Date.now());
    (this.reaper as { unref?: () => void }).unref?.();
  }

  private readonly reap = (): void => {
    this.reaper = undefined;
    const cutoff = Date.now() - this.idleTimeoutMs;
    let n = 0;
    while (n < this.idle.length && (this.idle[n]?.since ?? Infinity) <= cutoff) n++;
    for (const { conn } of this.idle.splice(0, n)) void conn.close();
    this.scheduleReap();
  };
}

/**
 * A connection lent by a Pool: the Connection API plus `release()`. Release it (or `await using`)
 * once its statements have ended; a connection released while a statement still runs is closed.
 * A released handle refuses statements with ConnectionClosedError.
 */
export class PooledConnection implements Connection {
  private released = false;

  private constructor(
    private readonly pool: Pool,
    private readonly conn: Connection,
  ) {}

  /** @internal */
  static create(pool: Pool, conn: Connection): PooledConnection {
    return new PooledConnection(pool, conn);
  }

  get serverInfo(): ServerInfo {
    return this.conn.serverInfo;
  }

  get revision(): number | undefined {
    return this.conn.revision;
  }

  /** `'closed'` once released. */
  get state(): ConnectionState {
    return this.released ? "closed" : this.conn.state;
  }

  async ping(opts: { signal?: AbortSignal } = {}): Promise<void> {
    return this.live().ping(opts);
  }

  async exec(sql: string, opts: StatementOptions = {}): Promise<void> {
    return this.live().exec(sql, opts);
  }

  async query(sql: string, opts: QueryOptions = {}): Promise<QueryResult> {
    return this.live().query(sql, opts);
  }

  insert(
    sql: string,
    columns: Record<string, Column<unknown>>,
    opts?: StatementOptions,
  ): Promise<void>;
  insert(sql: string, data: JsonEachRowInsert, opts?: StatementOptions): Promise<void>;
  insert(
    sql: string,
    data: Record<string, Column<unknown>> | JsonEachRowInsert,
    opts?: StatementOptions,
  ): Promise<void>;
  async insert(
    sql: string,
    data: Record<string, Column<unknown>> | JsonEachRowInsert,
    opts: StatementOptions = {},
  ): Promise<void> {
    return this.live().insert(sql, data, opts);
  }

  async insertStream(sql: string, opts: InsertStreamOptions = {}): Promise<InsertStream> {
    return this.live().insertStream(sql, opts);
  }

  /** Closes the connection and releases it (its slot is freed). */
  async close(): Promise<void> {
    if (this.released) return;
    await this.conn.close();
    this.release();
  }

  /** Returns the connection to the pool. Idempotent. */
  release(): void {
    if (this.released) return;
    this.released = true;
    this.pool.giveBack(this.conn);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.release();
  }

  /** @internal The lent connection; ConnectionClosedError once released. */
  get connection(): Connection {
    return this.live();
  }

  private live(): Connection {
    if (this.released) throw new ConnectionClosedError();
    return this.conn;
  }
}
