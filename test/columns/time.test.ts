import { describe, expect, it } from "vitest";
import { Time64Column, TimeColumn } from "../../src/columns/time.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

describe("TimeColumn", () => {
  it("is Int32 seconds on the wire, negative and above 24 h included", () => {
    // The server's bytes for toTime('25:00:01') (26.8): 91 5f 01 00; toTime(-1): ff ff ff ff.
    const vals = [90001, -1, -2147483648, 2147483647];
    const { bytes, decoded } = roundTrip(() => new TimeColumn(), vals);
    expect(hex(bytes.subarray(0, 8))).toBe("915f0100ffffffff");
    for (let i = 0; i < vals.length; i++) expect(decoded.at(i)).toBe(vals[i]);
    expect(decoded.type).toBe("Time");
    expect((decoded as TimeColumn).values).toBeInstanceOf(Int32Array);
  });

  it("rejects non-integers and values outside Int32", () => {
    const c = new TimeColumn();
    expect(() => c.append(1.5)).toThrow(RangeError);
    expect(() => c.append(2 ** 31)).toThrow(RangeError);
    expect(c.length).toBe(0);
  });
});

describe("Time64Column", () => {
  it("is Int64 ticks of 10^-p seconds on the wire", () => {
    // The server's bytes for toTime64('25:00:01.123456789', 9) (26.8).
    const { bytes, decoded } = roundTrip(() => new Time64Column(9), [90001123456789n, -1n]);
    expect(hex(bytes.subarray(0, 8))).toBe("1537fe04db510000");
    expect(decoded.at(0)).toBe(90001123456789n);
    expect(decoded.at(1)).toBe(-1n);
    expect(decoded.type).toBe("Time64(9)");
  });

  it("holds the Int64 extremes", () => {
    const vals = [-(1n << 63n), (1n << 63n) - 1n];
    const { decoded } = roundTrip(() => new Time64Column(0), vals);
    expect([decoded.at(0), decoded.at(1)]).toEqual(vals);
    const c = new Time64Column(3);
    expect(() => c.append(1n << 63n)).toThrow(RangeError);
    expect(() => c.append(1 as unknown as bigint)).toThrow(RangeError);
  });

  it("validates the precision", () => {
    expect(new Time64Column(0).type).toBe("Time64(0)");
    expect(() => new Time64Column(10)).toThrow(RangeError);
    expect(() => new Time64Column(-1)).toThrow(RangeError);
    expect(() => new Time64Column(1.5)).toThrow(RangeError);
  });

  it("decodes from an unaligned buffer", () => {
    const b = new Uint8Array(9);
    b.set([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 1);
    const r = new ByteReader(b);
    r.skip(1);
    const c = new Time64Column(6);
    c.decode(r, 1);
    expect(c.at(0)).toBe(-1n);
  });
});
