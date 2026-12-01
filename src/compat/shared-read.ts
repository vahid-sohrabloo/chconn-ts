import { ClickHouseError } from "../errors/clickhouse-error.js";

/**
 * A value read once and shared by every caller. A server error is kept: callers within
 * `retryMs` of it get it again instead of reading. Any other failure (a timeout, a broken
 * connection) belongs to the caller whose read it was: it is not kept, and callers that were
 * waiting on that read read again themselves, once (see `get`).
 */
export class SharedRead<T> {
  readonly #retryMs: number;
  /** The read that succeeded or is under way. */
  #read: Promise<T> | undefined;
  #failure: { error: unknown; at: number } | undefined;

  constructor(retryMs: number) {
    this.#retryMs = retryMs;
  }

  /** No read succeeded or is under way, and one may start. */
  due(): boolean {
    return (
      this.#read === undefined &&
      (this.#failure === undefined || Date.now() - this.#failure.at >= this.#retryMs)
    );
  }

  /**
   * The value: the shared read's, else `read()`'s, which becomes the shared read (`started` is
   * told of it). `signal` ends only this caller's wait, never the read. A caller whose wait on
   * another caller's read failed reads (or waits on the read another such caller started) once
   * more, and then fails with that read's error: so it waits on two reads at most.
   */
  async get(
    read: () => Promise<T>,
    signal?: AbortSignal,
    started?: (read: Promise<T>) => void,
  ): Promise<T> {
    for (let retried = false; ; retried = true) {
      let pending = this.#read;
      const mine = pending === undefined;
      if (pending === undefined) {
        if (!this.due()) throw this.#failure?.error;
        pending = this.#start(read);
        started?.(pending);
      }
      try {
        return await raced(pending, signal);
      } catch (e) {
        if (mine || retried || signal?.aborted || e instanceof ClickHouseError) throw e;
        // Another caller's read failed on its connection: read on ours.
      }
    }
  }

  #start(read: () => Promise<T>): Promise<T> {
    const pending = read();
    this.#read = pending;
    pending.then(
      () => {
        this.#failure = undefined;
      },
      (error: unknown) => {
        if (this.#read !== pending) return;
        this.#read = undefined;
        if (error instanceof ClickHouseError) this.#failure = { error, at: Date.now() };
      },
    );
    return pending;
  }
}

/** `p`, or a rejection with the signal's reason once it aborts. */
function raced<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
