import type { Column } from "../columns/column.js";
import { type Block, decodeBlock } from "./block.js";
import { driveDecoder } from "./drive.js";
import { StreamDecoder } from "./stream-decoder.js";

export interface NativeReaderOptions {
  /** Decode into these columns (types must match exactly) instead of creating new ones. */
  into?: readonly Column<unknown>[];
  /** Largest undecodable prefix to buffer, in bytes. Default 256 MiB. */
  maxPendingBytes?: number;
}

/** Reads Native-format blocks from chunks of bytes. Chunk boundaries may fall anywhere. */
export class NativeReader {
  constructor(
    private readonly source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    private readonly options: NativeReaderOptions = {},
  ) {}

  [Symbol.asyncIterator](): AsyncGenerator<Block, void> {
    const { into, maxPendingBytes } = this.options;
    const dec = new StreamDecoder(
      (r) => decodeBlock(r, into),
      maxPendingBytes === undefined ? {} : { maxPendingBytes },
    );
    return driveDecoder(dec, this.source);
  }
}
