import { describe, expect, it } from "vitest";
import { IntervalColumn, type IntervalUnit } from "../../src/columns/interval.js";
import { ByteReader } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

const UNITS: IntervalUnit[] = [
  "Nanosecond",
  "Microsecond",
  "Millisecond",
  "Second",
  "Minute",
  "Hour",
  "Day",
  "Week",
  "Month",
  "Quarter",
  "Year",
];

describe("IntervalColumn", () => {
  it.each(UNITS)("Interval%s keeps its unit in type", (unit) => {
    expect(new IntervalColumn(unit).type).toBe(`Interval${unit}`);
  });

  it("is Int64 on the wire, at the Int64 extremes", () => {
    const vals = [-(1n << 63n), -1n, 0n, (1n << 63n) - 1n];
    const { bytes, decoded } = roundTrip(() => new IntervalColumn("Day"), vals);
    // The server's bytes for toIntervalDay(-1) (26.8): ff ff ff ff ff ff ff ff.
    expect(hex(bytes.subarray(8, 16))).toBe("ffffffffffffffff");
    expect(hex(bytes.subarray(0, 8))).toBe("0000000000000080");
    for (let i = 0; i < vals.length; i++) expect(decoded.at(i)).toBe(vals[i]);
    expect((decoded as IntervalColumn).values).toBeInstanceOf(BigInt64Array);
  });

  it("rejects values outside Int64 and non-bigints", () => {
    const c = new IntervalColumn("Second");
    expect(() => c.append(1n << 63n)).toThrow(RangeError);
    expect(() => c.append(1 as unknown as bigint)).toThrow(RangeError);
    expect(c.length).toBe(0);
  });

  it("rejects an unknown unit", () => {
    expect(() => new IntervalColumn("Fortnight" as IntervalUnit)).toThrow(RangeError);
  });

  it("decodes the server's bytes", () => {
    const c = new IntervalColumn("Year");
    c.decode(new ByteReader(new Uint8Array(8).fill(0xff)), 1);
    expect(c.at(0)).toBe(-1n);
  });
});
