import { describe, expect, it } from "vitest";
import { DecimalColumn } from "../../src/columns/decimal.js";
import { roundTrip } from "./helpers.js";

describe("DecimalColumn", () => {
  it("parses and prints exactly", () => {
    const c = new DecimalColumn(18, 4);
    c.append("-12.3400");
    expect(c.type).toBe("Decimal(18, 4)");
    expect(c.raw(0)).toBe(-123400n);
    expect(c.at(0)).toBe("-12.3400");
  });

  it("zero-pads short fractions and handles |v| < 1", () => {
    const c = new DecimalColumn(18, 4);
    for (const v of ["1.2", "-0.05", "7", "+3.5", "0"]) c.append(v);
    expect(c.raw(0)).toBe(12000n);
    expect(c.at(1)).toBe("-0.0500");
    expect(c.at(2)).toBe("7.0000");
    expect(c.at(3)).toBe("3.5000");
    expect(c.at(4)).toBe("0.0000");
  });

  it("prints no dot at scale 0", () => {
    const c = new DecimalColumn(5, 0);
    c.append("-42");
    expect(c.at(0)).toBe("-42");
  });

  it("rejects excess precision, exponents, and junk", () => {
    const c = new DecimalColumn(18, 4);
    expect(() => c.append("1.23456")).toThrow(RangeError);
    expect(() => c.append("1e5")).toThrow(RangeError);
    expect(() => c.append("")).toThrow(RangeError);
    expect(() => c.append("1.")).toThrow(RangeError);
    expect(c.length).toBe(0);
  });

  it("rejects magnitude above 10^P - 1", () => {
    const c = new DecimalColumn(3, 1);
    c.append("99.9");
    c.append("-99.9");
    expect(() => c.append("100.0")).toThrow(RangeError);
    expect(() => c.appendRaw(-1000n)).toThrow(RangeError);
  });

  it("validates precision and scale", () => {
    expect(() => new DecimalColumn(0, 0)).toThrow(RangeError);
    expect(() => new DecimalColumn(77, 0)).toThrow(RangeError);
    expect(() => new DecimalColumn(5, 6)).toThrow(RangeError);
    expect(() => new DecimalColumn(5, -1)).toThrow(RangeError);
  });

  it("bounds-checks raw() and at()", () => {
    const c = new DecimalColumn(9, 2);
    expect(() => c.at(0)).toThrow(RangeError);
    expect(() => c.raw(0)).toThrow(RangeError);
  });

  it.each([
    [9, 4, 4],
    [18, 4, 8],
    [38, 6, 16],
    [76, 10, 32],
  ])("Decimal(%i, %i) uses %i-byte storage and round-trips its extremes", (p, s, size) => {
    const maxRaw = 10n ** BigInt(p) - 1n;
    const make = () => new DecimalColumn(p, s);
    const src = make();
    src.appendRaw(maxRaw);
    src.appendRaw(-maxRaw);
    src.appendRaw(0n);
    const text = [src.at(0), src.at(1), src.at(2)];
    const { bytes, decoded } = roundTrip(make, text);
    expect(bytes.length).toBe(3 * size);
    expect(decoded.length).toBe(3);
    expect(decoded.at(0)).toBe(text[0]);
    expect((decoded as DecimalColumn).raw(0)).toBe(maxRaw);
    expect((decoded as DecimalColumn).raw(1)).toBe(-maxRaw);
  });

  it("Decimal(76, 10) max prints as 66 integer digits and 10 fraction digits", () => {
    const c = new DecimalColumn(76, 10);
    const text = `${"9".repeat(66)}.${"9".repeat(10)}`;
    c.append(text);
    expect(c.at(0)).toBe(text);
  });
});
