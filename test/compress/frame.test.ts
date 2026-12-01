import { describe, expect, it } from "vitest";
import { cityHash128 } from "../../src/compress/cityhash.js";
import {
  type CompressionMethod,
  encodeFrame,
  FrameDecoder,
  registerZstd,
} from "../../src/compress/frame.js";
import { DecodeError } from "../../src/errors.js";
import { nodeZstd } from "../../src/transport/zstd.js";
import { fromHex, randomBytes, repeated } from "./helpers.js";

const MiB = 1 << 20;

registerZstd(nodeZstd);

// Frames built with chconn's layout by Go (github.com/go-faster/city v1.0.1, pierrec/lz4 v4.1.30).
const GO_NONE_FRAME =
  "126b0a176bc8d25acfc3c1bdebd91ace02190000001000000068656c6c6f20636c69636b686f757365";
const GO_LZ4_FRAME =
  "7e0a295b67ade6706c8c0e4c87a7089b8234000000e8030000ff0268656c6c6f20636c69636b686f757365201100ffffffb400c90300c903b06c6f20636c69636b686f75";

function decodeAll(stream: Uint8Array): Uint8Array[] {
  const d = new FrameDecoder();
  const out = d.push(stream);
  d.end();
  return out;
}

/** Rewrites the header fields and recomputes a valid checksum. */
function reframe(
  frame: Uint8Array,
  patch: { method?: number; compressed?: number; decompressed?: number },
): Uint8Array {
  const f = frame.slice();
  const dv = new DataView(f.buffer);
  if (patch.method !== undefined) f[16] = patch.method;
  if (patch.compressed !== undefined) dv.setUint32(17, patch.compressed, true);
  if (patch.decompressed !== undefined) dv.setUint32(21, patch.decompressed, true);
  const h = cityHash128(f.subarray(16));
  dv.setBigUint64(0, h.low, true);
  dv.setBigUint64(8, h.high, true);
  return f;
}

function header(method: number, compressed: number, decompressed: number): Uint8Array {
  const f = new Uint8Array(25);
  const dv = new DataView(f.buffer);
  f[16] = method;
  dv.setUint32(17, compressed, true);
  dv.setUint32(21, decompressed, true);
  return f;
}

describe("encodeFrame / FrameDecoder", () => {
  it.each(["ZSTD", "LZ4", ""])("encodeFrame rejects method %j with RangeError", (method) => {
    expect(() => encodeFrame(Uint8Array.of(1), method as CompressionMethod)).toThrow(RangeError);
  });

  it.each(["none", "lz4", "zstd"] as const)("round-trips with method %s", (method) => {
    for (const data of [
      new Uint8Array(0),
      randomBytes(1000, 1),
      repeated("abc", MiB),
      randomBytes(MiB, 2),
    ]) {
      expect(decodeAll(encodeFrame(data, method))).toEqual([data]);
    }
  });

  it("writes chconn's header: method byte, sizes including the 9-byte header", () => {
    const data = repeated("hello clickhouse ", 1000);
    const none = encodeFrame(data, "none");
    const dv = new DataView(none.buffer, none.byteOffset);
    expect(none[16]).toBe(0x02);
    expect(dv.getUint32(17, true)).toBe(1009);
    expect(dv.getUint32(21, true)).toBe(1000);
    expect(none.length).toBe(1025);
    const lz4 = encodeFrame(data, "lz4");
    expect(lz4[16]).toBe(0x82);
    expect(new DataView(lz4.buffer, lz4.byteOffset).getUint32(17, true)).toBe(lz4.length - 16);
  });

  it("produces the same checksum-only frame as Go", () => {
    expect(encodeFrame(new TextEncoder().encode("hello clickhouse"), "none")).toEqual(
      fromHex(GO_NONE_FRAME),
    );
  });

  it("decodes Go-produced frames", () => {
    expect(decodeAll(fromHex(GO_NONE_FRAME))).toEqual([
      new TextEncoder().encode("hello clickhouse"),
    ]);
    expect(decodeAll(fromHex(GO_LZ4_FRAME))).toEqual([repeated("hello clickhouse ", 1000)]);
  });

  it("decodes a 2-frame stream split at every cut point", () => {
    const a = repeated("first frame ", 300);
    const b = randomBytes(200, 3);
    const fa = encodeFrame(a, "lz4");
    const fb = encodeFrame(b, "none");
    const stream = new Uint8Array(fa.length + fb.length);
    stream.set(fa);
    stream.set(fb, fa.length);
    for (let cut = 0; cut <= stream.length; cut++) {
      const d = new FrameDecoder();
      const out = [...d.push(stream.subarray(0, cut)), ...d.push(stream.subarray(cut))];
      d.end();
      expect(out).toEqual([a, b]);
    }
  });

  it("decodes a stream pushed one byte at a time", () => {
    const a = repeated("xyz", 5000);
    const stream = encodeFrame(a, "lz4");
    const d = new FrameDecoder();
    const out: Uint8Array[] = [];
    for (let i = 0; i < stream.length; i++) out.push(...d.push(stream.subarray(i, i + 1)));
    d.end();
    expect(out).toEqual([a]);
  });

  it("does not alias the caller's chunks", () => {
    const data = randomBytes(100, 4);
    const frame = encodeFrame(data, "none");
    const d = new FrameDecoder();
    const chunk = frame.slice(0, 50);
    expect(d.push(chunk)).toEqual([]);
    chunk.fill(0);
    const [out] = d.push(frame.slice(50));
    expect(out).toEqual(data);
    const whole = frame.slice();
    const [view] = d.push(whole);
    whole.fill(0);
    expect(view).toEqual(data);
  });

  it("rejects data over 128 MiB with RangeError", () => {
    expect(() => encodeFrame(new Uint8Array(128 * MiB + 1), "none")).toThrow(RangeError);
  });
});

describe("FrameDecoder errors", () => {
  it("throws a checksum DecodeError with both checksums in hex when a payload bit flips", () => {
    const data = randomBytes(500, 5);
    const frame = encodeFrame(data, "lz4");
    const h = cityHash128(frame.subarray(16));
    frame[40] = (frame[40] as number) ^ 0x01;
    const bad = cityHash128(frame.subarray(16));
    const hex = (v: bigint) => v.toString(16).padStart(16, "0");
    expect(() => decodeAll(frame)).toThrow(DecodeError);
    expect(() => decodeAll(frame)).toThrow(/checksum/);
    expect(() => decodeAll(frame)).toThrow(hex(h.low));
    expect(() => decodeAll(frame)).toThrow(hex(h.high));
    expect(() => decodeAll(frame)).toThrow(hex(bad.low));
    expect(() => decodeAll(frame)).toThrow(hex(bad.high));
  });

  it("writes ZSTD frames with method byte 0x90", () => {
    expect(encodeFrame(repeated("abc", 1000), "zstd")[16]).toBe(0x90);
  });

  it("rejects a ZSTD frame whose payload is not ZSTD", () => {
    const frame = reframe(encodeFrame(randomBytes(10, 6), "none"), { method: 0x90 });
    expect(() => decodeAll(frame)).toThrow(DecodeError);
  });

  it("rejects a ZSTD frame that inflates past its declared size", () => {
    const frame = encodeFrame(repeated("abc", 1000), "zstd");
    expect(() => decodeAll(reframe(frame, { decompressed: 100 }))).toThrow(DecodeError);
  });

  it("rejects a ZSTD frame that inflates to less than its declared size", () => {
    const frame = encodeFrame(repeated("abc", 1000), "zstd");
    expect(() => decodeAll(reframe(frame, { decompressed: 5000 }))).toThrow(
      new DecodeError("zstd: decompressed 1000 bytes, expected 5000"),
    );
  });

  it("without a ZSTD codec, encoding throws RangeError and a ZSTD frame DecodeError", () => {
    const frame = encodeFrame(repeated("abc", 1000), "zstd");
    registerZstd(undefined);
    try {
      expect(() => encodeFrame(Uint8Array.of(1), "zstd")).toThrow(RangeError);
      expect(() => decodeAll(frame)).toThrow(
        new DecodeError("the server sent a ZSTD frame, but this runtime has no ZSTD"),
      );
    } finally {
      registerZstd(nodeZstd);
    }
  });

  it("rejects an unknown method byte", () => {
    const frame = reframe(encodeFrame(randomBytes(10, 6), "none"), { method: 0x05 });
    expect(() => decodeAll(frame)).toThrow(DecodeError);
  });

  it("rejects a compressed size below the 9-byte header", () => {
    expect(() => new FrameDecoder().push(header(0x02, 8, 0))).toThrow(
      new DecodeError("invalid compressed frame size: 8"),
    );
  });

  it("rejects a decompressed size above 128 MiB", () => {
    expect(() => new FrameDecoder().push(header(0x82, 100, 128 * MiB + 1))).toThrow(
      new DecodeError("decompressed frame size 134217729 exceeds the maximum 134217728"),
    );
  });

  it("rejects a huge declared compressed size from the header alone", () => {
    expect(() => new FrameDecoder().push(header(0x82, 0xffffffff, 10))).toThrow(
      new DecodeError("invalid compressed frame size: 4294967295"),
    );
  });

  it("rejects, from the header alone, an LZ4 frame declaring more than LZ4 can expand to", () => {
    // A 1-byte payload declaring 128 MiB: rejected before the payload arrives, so nothing is
    // allocated for it.
    expect(() => new FrameDecoder().push(header(0x82, 10, 128 * MiB))).toThrow(
      new DecodeError(
        "LZ4 frame declares 134217728 decompressed bytes but 1 compressed bytes expand to at most 271",
      ),
    );
    // The bound is inclusive: 255 * payload + 16 is accepted (the header alone is not rejected).
    expect(new FrameDecoder().push(header(0x82, 10, 271))).toEqual([]);
  });

  it("accepts real worst-case LZ4 expansion (1 MiB of zeros)", () => {
    const data = new Uint8Array(MiB);
    const frame = encodeFrame(data, "lz4");
    expect(data.length).toBeLessThanOrEqual(255 * (frame.length - 25) + 16);
    expect(decodeAll(frame)).toEqual([data]);
  });

  it("rejects an LZ4 payload that decodes to a different size than declared", () => {
    const data = repeated("abc", 1000);
    const frame = encodeFrame(data, "lz4");
    expect(() => decodeAll(reframe(frame, { decompressed: 1001 }))).toThrow(DecodeError);
    expect(() => decodeAll(reframe(frame, { decompressed: 999 }))).toThrow(DecodeError);
  });

  it("rejects a checksum-only payload whose length differs from the declared size", () => {
    const frame = encodeFrame(randomBytes(10, 7), "none");
    expect(() => decodeAll(reframe(frame, { decompressed: 11 }))).toThrow(DecodeError);
  });

  it("end() throws on a truncated frame", () => {
    const frame = encodeFrame(randomBytes(10, 8), "none");
    const d = new FrameDecoder();
    expect(d.push(frame.subarray(0, frame.length - 1))).toEqual([]);
    expect(() => d.end()).toThrow(DecodeError);
  });

  it.each([
    [
      "a checksum error",
      () => {
        const f = encodeFrame(randomBytes(50, 9), "none");
        f[30] = (f[30] as number) ^ 1;
        return f;
      },
    ],
    ["a payload error", () => reframe(encodeFrame(randomBytes(50, 9), "none"), { method: 0x90 })],
    ["a header error", () => header(0x02, 8, 0)],
  ])("is unusable after %s", (_name, bad) => {
    const d = new FrameDecoder();
    expect(() => d.push(bad())).toThrow(DecodeError);
    const unusable = new DecodeError("FrameDecoder is unusable after a previous error");
    expect(() => d.push(encodeFrame(randomBytes(10, 10), "none"))).toThrow(unusable);
    expect(() => d.push(new Uint8Array(0))).toThrow(unusable);
    expect(() => d.end()).toThrow(unusable);
  });
});
