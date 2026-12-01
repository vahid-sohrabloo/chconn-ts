import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeFrame } from "../../src/compress/frame.js";
import { lz4DecompressBlock } from "../../src/compress/lz4.js";
import { DecodeError, MaxPendingBytesError, NeedMoreData } from "../../src/errors.js";
import { type Block, decodeBlock } from "../../src/format/block.js";
import { StreamDecoder } from "../../src/format/stream-decoder.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";
import { readCompressed } from "../../src/protocol/compressed.js";

// Count real LZ4 decompressions, whichever module calls them.
vi.mock("../../src/compress/lz4.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../../src/compress/lz4.js")>();
  return { ...m, lz4DecompressBlock: vi.fn(m.lz4DecompressBlock) };
});
const lz4Calls = (): number => vi.mocked(lz4DecompressBlock).mock.calls.length;

const opts = { blockInfo: true, customSerialization: true };
const CAP = 256 * 1024 * 1024;

/** A 40-row block: UInt32 `n` (0..39) and String `s` ("row<i>"), with BlockInfo and has_custom. */
function blockBytes(): Uint8Array {
  const w = new ByteWriter();
  w.uvarint(1);
  w.u8(0);
  w.uvarint(2);
  w.i32(-1);
  w.uvarint(0);
  w.uvarint(2); // columns
  w.uvarint(40); // rows
  w.string("n");
  w.string("UInt32");
  w.u8(0);
  for (let i = 0; i < 40; i++) w.u32(i);
  w.string("s");
  w.string("String");
  w.u8(0);
  for (let i = 0; i < 40; i++) w.string(`row${i}`);
  return w.finish().slice();
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** `data` split at the given cut points, each part an LZ4 frame. */
function framed(data: Uint8Array, cuts: number[]): Uint8Array {
  const bounds = [0, ...cuts, data.length];
  const frames: Uint8Array[] = [];
  for (let i = 1; i < bounds.length; i++) {
    frames.push(encodeFrame(data.subarray(bounds[i - 1], bounds[i]), "lz4"));
  }
  return concat(frames);
}

const summary = (b: Block) => ({
  rows: b.rows,
  names: b.names,
  values: b.columns.map((c) => Array.from({ length: c.length }, (_, i) => c.at(i))),
});

const expected = {
  rows: 40,
  names: ["n", "s"],
  values: [
    Array.from({ length: 40 }, (_, i) => i),
    Array.from({ length: 40 }, (_, i) => `row${i}`),
  ],
};

const decodeInner = (inner: ByteReader) => decodeBlock(inner, undefined, opts);

beforeEach(() => {
  vi.mocked(lz4DecompressBlock).mockClear();
});

describe("readCompressed", () => {
  const data = blockBytes();
  const stream = framed(data, [5, 200]);

  it("decodes a block split over 3 frames and stops at the region end", () => {
    const tail = Uint8Array.of(0x05);
    const r = new ByteReader(concat([stream, tail]));
    expect(summary(readCompressed(r, decodeInner, CAP))).toEqual(expected);
    expect(r.offset).toBe(stream.length);
    expect(lz4Calls()).toBe(3);
  });

  it("decodes the same through StreamDecoder at every cut point", () => {
    for (let cut = 0; cut <= stream.length; cut++) {
      const dec = new StreamDecoder((r) => summary(readCompressed(r, decodeInner, CAP)));
      const out = [
        ...dec.push(stream.subarray(0, cut)),
        ...dec.push(stream.subarray(cut)),
        ...dec.end(),
      ];
      expect(out).toEqual([expected]);
    }
  });

  it("decompresses each frame exactly once across retries", () => {
    // 1-byte chunks plus a forced flush after each: a retry at every byte, one pending buffer.
    expect(stream.length).toBeLessThan(1024);
    const cache = {};
    const dec = new StreamDecoder((r) => summary(readCompressed(r, decodeInner, CAP, cache)));
    const out: unknown[] = [];
    for (let i = 0; i < stream.length; i++) {
      out.push(...dec.push(stream.subarray(i, i + 1)), ...dec.flush());
    }
    out.push(...dec.end());
    expect(out).toEqual([expected]);
    expect(lz4Calls()).toBe(3);
  });

  it("keeps decompressed frames when the retry sees the bytes in a new buffer", () => {
    // StreamDecoder moves pending bytes to a bigger buffer as a block arrives.
    const cache = {};
    const partial = new Uint8Array(stream.length - 1);
    partial.set(stream.subarray(0, partial.length));
    expect(() => readCompressed(new ByteReader(partial), decodeInner, CAP, cache)).toThrow(
      NeedMoreData,
    );
    expect(lz4Calls()).toBe(2);
    const grown = new Uint8Array(stream.length + 7);
    grown.set(stream, 7);
    const r = new ByteReader(grown.subarray(7));
    expect(summary(readCompressed(r, decodeInner, CAP, cache))).toEqual(expected);
    expect(lz4Calls()).toBe(3);
  });

  it("does not reuse frames of another region that starts with the same frame", () => {
    const cache = {};
    // Two frames of `stream` (cut at 5 and 200), then a region framed at 5 and 100.
    const firstTwo = stream.subarray(0, stream.length - 1);
    expect(() => readCompressed(new ByteReader(firstTwo), decodeInner, CAP, cache)).toThrow(
      NeedMoreData,
    );
    const other = framed(data, [5, 100]);
    expect(other.subarray(0, 30)).toEqual(stream.subarray(0, 30));
    const r = new ByteReader(other);
    expect(summary(readCompressed(r, decodeInner, CAP, cache))).toEqual(expected);
    expect(r.offset).toBe(other.length);
  });

  it("reports the next frame header, then the frame payload, as needed", () => {
    const first = encodeFrame(data.subarray(0, 5), "lz4");
    const prefix = 3; // bytes before the compressed region
    const header = new Uint8Array(prefix + first.length + 10);
    header.set(stream.subarray(0, first.length + 10), prefix);
    const r = new ByteReader(header, prefix);
    const err = catchErr(() => readCompressed(r, decodeInner, CAP));
    expect(err).toBeInstanceOf(NeedMoreData);
    expect((err as NeedMoreData).needed).toBe(prefix + first.length + 25);
    expect(r.offset).toBe(prefix);

    const second = encodeFrame(data.subarray(5, 200), "lz4");
    const partial = new Uint8Array(prefix + first.length + 30);
    partial.set(stream.subarray(0, first.length + 30), prefix);
    const err2 = catchErr(() => readCompressed(new ByteReader(partial, prefix), decodeInner, CAP));
    expect((err2 as NeedMoreData).needed).toBe(prefix + first.length + second.length);
  });

  it("throws on trailing bytes after the block", () => {
    const withExtra = framed(concat([data, Uint8Array.of(0)]), [5, 200]);
    expect(() => readCompressed(new ByteReader(withExtra), decodeInner, CAP)).toThrow(
      new DecodeError("compressed region has trailing bytes"),
    );
  });

  it("throws DecodeError on a corrupt checksum", () => {
    const bad = stream.slice();
    bad[3] = (bad[3] as number) ^ 0xff;
    expect(() => readCompressed(new ByteReader(bad), decodeInner, CAP)).toThrow(
      /checksum mismatch/,
    );
    expect(() => readCompressed(new ByteReader(bad), decodeInner, CAP)).toThrow(DecodeError);
  });

  it("rejects a region whose decompressed size passes the cap, from the header alone", () => {
    const first = encodeFrame(data.subarray(0, 5), "lz4");
    const header = new Uint8Array(25);
    const dv = new DataView(header.buffer);
    header[16] = 0x82;
    dv.setUint32(17, 1024 * 1024, true);
    dv.setUint32(21, 128 * 1024 * 1024, true);
    const r = new ByteReader(concat([first, header]));
    expect(() => readCompressed(r, decodeInner, 128 * 1024 * 1024)).toThrow(DecodeError);
    // A larger cap only needs the rest of the frame.
    expect(() => readCompressed(r, decodeInner, 256 * 1024 * 1024)).toThrow(NeedMoreData);
  });

  it("honors the maxBytes cap exactly", () => {
    expect(summary(readCompressed(new ByteReader(stream), decodeInner, data.length))).toEqual(
      expected,
    );
    expect(() => readCompressed(new ByteReader(stream), decodeInner, data.length - 1)).toThrow(
      new MaxPendingBytesError(
        `compressed region decompresses to more than the maximum ${data.length - 1} bytes`,
      ),
    );
  });

  it("propagates inner DecodeErrors", () => {
    const bad = data.slice();
    bad[0] = 9; // unknown BlockInfo field id
    expect(() => readCompressed(new ByteReader(framed(bad, [5])), decodeInner, CAP)).toThrow(
      DecodeError,
    );
  });
});

function catchErr(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected a throw");
}
