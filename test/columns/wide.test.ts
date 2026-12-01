import { describe, expect, it } from "vitest";
import {
  Int128Column,
  Int256Column,
  UInt128Column,
  UInt256Column,
} from "../../src/columns/wide.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

function leBytes(v: bigint, size: number): number[] {
  let u = BigInt.asUintN(size * 8, v);
  const out: number[] = [];
  for (let i = 0; i < size; i++) {
    out.push(Number(u & 0xffn));
    u >>= 8n;
  }
  return out;
}

const cases = [
  ["Int128", Int128Column, 16, -(1n << 127n), (1n << 127n) - 1n],
  ["UInt128", UInt128Column, 16, 0n, (1n << 128n) - 1n],
  ["Int256", Int256Column, 32, -(1n << 255n), (1n << 255n) - 1n],
  ["UInt256", UInt256Column, 32, 0n, (1n << 256n) - 1n],
] as const;

describe.each(cases)("%s", (name, Ctor, size, min, max) => {
  const values = [min, max, 0n, 1n, ...(min < 0n ? [-1n] : []), 0x0123456789abcdefn];

  it("round-trips with little-endian two's complement bytes", () => {
    const { bytes, decoded } = roundTrip(() => new Ctor(), values);
    expect(decoded.type).toBe(name);
    expect(decoded.length).toBe(values.length);
    values.forEach((v, i) => {
      expect(decoded.at(i)).toBe(v);
      expect(Array.from(bytes.subarray(i * size, (i + 1) * size))).toEqual(leBytes(v, size));
    });
  });

  it("rejects out-of-range values with RangeError", () => {
    const c = new Ctor();
    expect(() => c.append(max + 1n)).toThrow(RangeError);
    expect(() => c.append(min - 1n)).toThrow(RangeError);
    expect(c.length).toBe(0);
  });

  it("does not expose raw storage as values", () => {
    const c = new Ctor();
    // @ts-expect-error values is not part of wide columns
    expect(c.values).toBeUndefined();
    expect("values" in c).toBe(false);
  });

  it("bounds-checks at()", () => {
    const c = new Ctor();
    c.append(1n);
    expect(() => c.at(1)).toThrow(RangeError);
    expect(() => c.at(-1)).toThrow(RangeError);
  });

  it("decodes from an odd source offset and copies on first append without mutating the source", () => {
    const { bytes } = roundTrip(() => new Ctor(), values);
    const shifted = new Uint8Array(bytes.length + 1);
    shifted.set(bytes, 1);
    const src = shifted.subarray(1);
    const before = src.slice();
    const c = new Ctor();
    c.decode(new ByteReader(src), values.length);
    c.append(7n);
    expect(c.at(values.length)).toBe(7n);
    expect(c.at(0)).toBe(min);
    expect(src).toEqual(before);
  });

  it("copy-on-write after an aligned zero-copy decode", () => {
    const { bytes } = roundTrip(() => new Ctor(), values);
    const before = bytes.slice();
    const c = new Ctor();
    c.decode(new ByteReader(bytes), values.length);
    c.reset();
    c.append(5n);
    c.append(6n);
    expect(bytes).toEqual(before);
    expect(c.at(1)).toBe(6n);
  });
});
