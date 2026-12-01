import type { ByteReader, ByteWriter } from "../internal/bytes.js";

export interface Column<T> {
  /** Canonical ClickHouse type. */
  readonly type: string;
  readonly length: number;
  at(i: number): T;
  append(value: T): void;
  /** @internal Appends the type's default value (what a masked Nullable row stores). */
  appendDefault(): void;
  /** @internal Shrinks to `length` rows, keeping capacity. RangeError if `length` > current length. */
  truncate(length: number): void;
  /** Sets length to 0 and keeps capacity. */
  reset(): void;
  /** @internal State before data (LowCardinality version); no-op by default. */
  readPrefix(r: ByteReader): void;
  /** @internal */
  writePrefix(w: ByteWriter): void;
  /** @internal Replaces contents with `rows` rows. */
  decode(r: ByteReader, rows: number): void;
  /** @internal */
  encode(w: ByteWriter): void;
}
