import { DecodeError, MaxPendingBytesError, NeedMoreData } from "../errors.js";
import { ByteReader } from "../internal/bytes.js";

export interface StreamDecoderOptions {
  /** Largest undecodable prefix to buffer, in bytes. Default 256 MiB. */
  maxPendingBytes?: number;
}

/** @internal */
export const DEFAULT_MAX_PENDING_BYTES = 256 * 1024 * 1024;

/**
 * Turns arbitrary chunks into decoded items. Pending bytes are copied (never aliasing the
 * caller's chunk), and a buffer that decoded items may view is never overwritten: growth and
 * compaction allocate a new buffer.
 *
 * Retries after NeedMoreData are throttled to stay linear, so a complete item can sit deferred
 * until more bytes arrive. A transport that can go idle (a network socket awaiting a response)
 * MUST call `flush()`/`flushIter()` when idle, or it can wait forever on an item it already holds.
 * Transports should not do this themselves: `driveDecoder` (drive.ts) implements the policy
 * below over any chunk source, and NativeReader uses it.
 *
 * Idle policy: `flush` is unthrottled, so the transport must pace it.
 * Wait only while `deferred` is true (a flush would retry), so a skipped flush never doubles the
 * wait; start the idle wait at 1 ms, double it after each idle flush that decodes nothing, and
 * reset to 1 ms whenever any path decodes an item. That bounds
 * decode attempts per item to about log2(arrival time in ms) plus the throttle attempts, and the
 * stall to about the item's own arrival time.
 */
export class StreamDecoder<T> {
  private buf = new Uint8Array(0);
  private start = 0;
  private stop = 0;
  /** Throttled retries wait for pending >= max(2x the failed length, needed): keeps re-parsing linear. */
  private retryAt = 0;
  /** Pending length at the last failed attempt (0 after a success). */
  private failedLen = 0;
  /** Lower bound, from the last failure, on the pending length that can succeed. */
  private needed = 0;
  private readonly maxPending: number;

  constructor(
    private readonly decode: (r: ByteReader) => T,
    options: StreamDecoderOptions = {},
  ) {
    this.maxPending = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
  }

  /**
   * Returns every complete item in the chunk. Items decoded into shared mutable storage (such as
   * `into` columns) would alias each other here; use `pushIter` to consume them one at a time.
   */
  push(chunk: Uint8Array): T[] {
    return [...this.pushIter(chunk)];
  }

  /** Like `push`, but decodes lazily, so each item can be consumed before the next is decoded. */
  *pushIter(chunk: Uint8Array): Generator<T, void> {
    this.append(chunk);
    yield* this.drain(false);
    if (this.stop - this.start > this.maxPending) {
      throw new MaxPendingBytesError(`block exceeds maxPendingBytes (${this.maxPending})`);
    }
  }

  /** Decodes what the retry throttle held back; throws DecodeError if bytes still remain. */
  end(): T[] {
    return [...this.endIter()];
  }

  *endIter(): Generator<T, void> {
    yield* this.drain(true);
    if (this.stop > this.start) {
      throw new DecodeError(`stream ended with ${this.stop - this.start} undecoded bytes`);
    }
  }

  /**
   * Forces one retry if bytes arrived since the last failed attempt and pending reaches the
   * known needed size; otherwise returns []. Call when the source goes idle. Eager, so items
   * decoded into shared `into` columns would alias each other: use `flushIter` for those.
   */
  flush(): T[] {
    return [...this.flushIter()];
  }

  /**
   * True when a flush would retry: bytes arrived since the last failed attempt and pending
   * reaches the known needed size. False when nothing is pending or a retry cannot succeed yet.
   */
  get deferred(): boolean {
    const pending = this.stop - this.start;
    return pending > this.failedLen && pending >= this.needed;
  }

  /** Lazy `flush`: each item can be consumed before the next is decoded (see `pushIter`). */
  *flushIter(): Generator<T, void> {
    if (!this.deferred) return;
    yield* this.drain(true);
  }

  private append(chunk: Uint8Array): void {
    const pending = this.stop - this.start;
    if (this.stop + chunk.length > this.buf.length) {
      // New buffer: the old one may be viewed by decoded items.
      const next = new Uint8Array(Math.max(2 * (pending + chunk.length), 1024));
      next.set(this.buf.subarray(this.start, this.stop));
      this.buf = next;
      this.stop = pending;
      this.start = 0;
    }
    this.buf.set(chunk, this.stop);
    this.stop += chunk.length;
  }

  private *drain(force: boolean): Generator<T, void> {
    while (this.stop > this.start) {
      const pending = this.stop - this.start;
      if (!force && pending < this.retryAt && pending <= this.maxPending) return;
      const r = new ByteReader(this.buf.subarray(this.start, this.stop));
      let item: T;
      try {
        item = this.decode(r);
      } catch (e) {
        if (e instanceof NeedMoreData) {
          this.failedLen = pending;
          this.needed = e.needed ?? 0;
          this.retryAt = Math.max(2 * pending, this.needed);
          return;
        }
        throw e;
      }
      this.start += r.offset;
      this.retryAt = 0;
      this.failedLen = 0;
      this.needed = 0;
      yield item;
    }
  }
}
