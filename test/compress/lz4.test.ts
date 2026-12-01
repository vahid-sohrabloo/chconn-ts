import { describe, expect, it } from "vitest";
import { lz4CompressBlock, lz4DecompressBlock } from "../../src/compress/lz4.js";
import { ChconnError, DecodeError } from "../../src/errors.js";
import { fromHex, prng, randomBytes, repeated } from "./helpers.js";

function repetitive(n: number): Uint8Array {
  return repeated("SELECT number FROM system.numbers LIMIT 10;", n);
}

const MiB = 1 << 20;

function roundTrip(data: Uint8Array): Uint8Array {
  const block = lz4CompressBlock(data);
  const back = lz4DecompressBlock(block, data.length);
  expect(back).toEqual(data);
  return block;
}

describe("lz4 block round-trip", () => {
  it("round-trips 1 MiB of random bytes", () => {
    roundTrip(randomBytes(MiB, 42));
  });

  it("round-trips and shrinks 1 MiB of zeros", () => {
    const block = roundTrip(new Uint8Array(MiB));
    expect(block.length).toBeLessThan(MiB / 100);
  });

  it("round-trips and shrinks 1 MiB of repetitive text", () => {
    const block = roundTrip(repetitive(MiB));
    expect(block.length).toBeLessThan(MiB / 50);
  });

  it("round-trips 0 bytes", () => {
    roundTrip(new Uint8Array(0));
  });

  it.each([1, 4, 5, 12, 13, 14, 15, 16, 17, 64, 255, 270, 1000])(
    "round-trips %d bytes of mixed data",
    (n) => {
      roundTrip(randomBytes(n, n));
      roundTrip(new Uint8Array(n).fill(7));
      roundTrip(repetitive(n));
    },
  );

  it("decodes a block produced by pierrec/lz4 (Go)", () => {
    // Payload of the Go-generated frame in frame.test.ts: "hello clickhouse " repeated to 1000 bytes.
    const block = fromHex(
      "ff0268656c6c6f20636c69636b686f757365201100ffffffb400c90300c903b06c6f20636c69636b686f75",
    );
    expect(lz4DecompressBlock(block, 1000)).toEqual(repeated("hello clickhouse ", 1000));
  });
});

describe("lz4 corrupt blocks", () => {
  const cases: [string, number[], number][] = [
    ["an empty block", [], 0],
    ["a match offset of 0", [0x10, 0x61, 0x00, 0x00, 0x00], 10],
    ["a match offset beyond the output start", [0x10, 0x61, 0x02, 0x00, 0x00], 10],
    ["a literal run past the end of the input", [0x50, 0x61, 0x62], 5],
    ["a literal run past the declared size", [0x30, 0x61, 0x62, 0x63], 2],
    ["a match past the declared size", [0x10, 0x61, 0x01, 0x00, 0x00], 3],
    ["a truncated match offset", [0x10, 0x61, 0x01], 5],
    ["a truncated length extension", [0xf0, 0xff], 300],
    ["output shorter than the declared size", [0x30, 0x61, 0x62, 0x63], 4],
  ];

  it.each(cases)("rejects %s", (_name, bytes, size) => {
    expect(() => lz4DecompressBlock(Uint8Array.from(bytes), size)).toThrow(DecodeError);
  });

  it("rejects a negative or non-integer declared size", () => {
    expect(() => lz4DecompressBlock(Uint8Array.from([0x00]), -1)).toThrow(DecodeError);
    expect(() => lz4DecompressBlock(Uint8Array.from([0x00]), 1.5)).toThrow(DecodeError);
  });

  it("only ever throws DecodeError or returns exactly-sized output for 200 random corruptions", () => {
    const data = repetitive(4096);
    data.set(randomBytes(512, 9), 1000);
    const block = lz4CompressBlock(data);
    const next = prng(1234);
    for (let i = 0; i < 200; i++) {
      const bad = block.slice();
      const flips = 1 + (next() % 4);
      for (let f = 0; f < flips; f++) bad[next() % bad.length] = next() & 0xff;
      const cut = next() % 8 === 0 ? next() % bad.length : bad.length;
      try {
        const out = lz4DecompressBlock(bad.subarray(0, cut), data.length);
        expect(out.length).toBe(data.length);
      } catch (e) {
        expect(e).toBeInstanceOf(DecodeError);
        expect(e).toBeInstanceOf(ChconnError);
      }
    }
  });
});
