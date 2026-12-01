import type { Column } from "../columns/column.js";
import { ByteWriter } from "../internal/bytes.js";
import { encodeBlock } from "./block.js";

/** Writes Native-format blocks to a sink. Await each `writeBlock` before the next. */
export class NativeWriter {
  constructor(private readonly sink: { write(chunk: Uint8Array): void | Promise<void> }) {}

  /** Column order follows `Object.entries`: integer-like names come first, in numeric order. */
  async writeBlock(columns: Record<string, Column<unknown>>): Promise<void> {
    // Fresh writer per block: the sink may keep the chunk.
    const w = new ByteWriter();
    encodeBlock(w, columns);
    await this.sink.write(w.finish());
  }
}
