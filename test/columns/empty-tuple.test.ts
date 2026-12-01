import { describe, expect, it } from "vitest";
import type { ArrayColumn } from "../../src/columns/array.js";
import { createColumn } from "../../src/columns/factory.js";
import { TupleColumn } from "../../src/columns/tuple.js";
import { formatType, parseType } from "../../src/columns/type-parser.js";
import { NeedMoreData } from "../../src/errors.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function encode(c: { encode(w: ByteWriter): void }): Uint8Array {
  const w = new ByteWriter();
  c.encode(w);
  return w.finish().slice();
}

describe("empty Tuple()", () => {
  it("parses and formats as Tuple()", () => {
    expect(parseType("Tuple()")).toEqual({ name: "Tuple", args: [] });
    expect(parseType("Tuple( )")).toEqual({ name: "Tuple", args: [] });
    expect(formatType(parseType("Tuple()"))).toBe("Tuple()");
    expect(formatType(parseType("Array(Tuple())"))).toBe("Array(Tuple())");
  });

  it("is one '0' byte per row, as the server writes it", () => {
    const c = createColumn("Tuple()");
    expect(c).toBeInstanceOf(TupleColumn);
    expect(c.type).toBe("Tuple()");
    c.append([]);
    c.appendDefault();
    c.append([]);
    expect(c.length).toBe(3);
    expect(c.at(2)).toEqual([]);
    // SELECT tuple() FROM numbers(3) FORMAT Native (26.8): 30 30 30.
    expect(hex(encode(c))).toBe("303030");
  });

  it("skips one byte per row whatever it holds, atomically", () => {
    const c = new TupleColumn([]);
    const r = new ByteReader(new Uint8Array([0, 1, 0x30, 9]));
    c.decode(r, 3);
    expect(c.length).toBe(3);
    expect(r.offset).toBe(3);
    expect(() => c.decode(new ByteReader(new Uint8Array([0x30])), 2)).toThrow(NeedMoreData);
    expect(c.length).toBe(0);
  });

  it("rejects a non-empty value, truncates and resets", () => {
    const c = new TupleColumn([]);
    expect(() => c.append([1])).toThrow(RangeError);
    c.append([]);
    c.append([]);
    c.truncate(1);
    expect(c.length).toBe(1);
    expect(() => c.truncate(2)).toThrow(RangeError);
    expect(() => c.at(1)).toThrow(RangeError);
    c.reset();
    expect(c.length).toBe(0);
  });

  it("is unnamed when constructed with no names", () => {
    const c = new TupleColumn([], []);
    expect(c.type).toBe("Tuple()");
    c.append([]);
    expect(c.at(0)).toEqual([]);
  });

  it("round-trips inside Array", () => {
    const c = createColumn("Array(Tuple())") as ArrayColumn<unknown>;
    c.append([[], []]);
    c.append([]);
    c.append([[]]);
    const bytes = encode(c);
    // SELECT [(), ()] FORMAT Native (26.8): offset 2, then 30 30.
    expect(hex(bytes)).toBe(
      `${"0200000000000000"}${"0200000000000000"}${"0300000000000000"}303030`,
    );
    const out = createColumn("Array(Tuple())");
    out.decode(new ByteReader(bytes), 3);
    expect([out.at(0), out.at(1), out.at(2)]).toEqual([[[], []], [], [[]]]);
  });

  it("nests in Nullable and a non-empty Tuple", () => {
    expect(createColumn("Nullable(Tuple())").type).toBe("Nullable(Tuple())");
    const t = createColumn("Tuple(UInt8, Tuple())");
    t.append([1, []]);
    expect(t.at(0)).toEqual([1, []]);
  });
});
