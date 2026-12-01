import { describe, expect, it } from "vitest";
import { NeedMoreData } from "../../src/errors.js";
import { driveDecoder } from "../../src/format/drive.js";
import { StreamDecoder } from "../../src/format/stream-decoder.js";
import type { ByteReader } from "../../src/internal/bytes.js";

// Items are a length byte followed by that many bytes; the item is the length. NeedMoreData
// gives no size hint, so the x2 retry throttle decides when a push retries.
const decoder = () =>
  new StreamDecoder((r: ByteReader) => {
    if (r.remaining() < 1) throw new NeedMoreData(r.offset + 1);
    const n = r.buffer[r.offset] as number;
    if (r.remaining() < 1 + n) throw new NeedMoreData(r.offset + 1);
    r.skip(1 + n);
    return n;
  });

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("driveDecoder", () => {
  it("drives a sync source", async () => {
    const chunks = [Uint8Array.of(2, 0), Uint8Array.of(0, 1), Uint8Array.of(0)];
    expect(await all(driveDecoder(decoder(), chunks))).toEqual([2, 1]);
  });

  it("flushes an item the throttle deferred while an async source is idle", async () => {
    // 4 then 3 bytes of one 7-byte item: 7 pending is below the x2 retry threshold (8).
    const chunks = [Uint8Array.of(6, 0, 0, 0), Uint8Array.of(0, 0, 0)];
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let i = 0;
        return {
          next: () =>
            i < chunks.length
              ? Promise.resolve({ done: false, value: chunks[i++] as Uint8Array })
              : new Promise<IteratorResult<Uint8Array>>(() => {}),
        };
      },
    };
    for await (const n of driveDecoder(decoder(), source)) {
      expect(n).toBe(6);
      return;
    }
    throw new Error("no item");
  });

  it("throws DecodeError when the source ends mid-item", async () => {
    await expect(all(driveDecoder(decoder(), [Uint8Array.of(3, 0)]))).rejects.toThrow(
      /undecoded bytes/,
    );
  });
});
