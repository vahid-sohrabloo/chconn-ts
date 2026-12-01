import { describe, expect, it } from "vitest";
import { ArrayColumn } from "../../src/columns/array.js";
import { createColumn } from "../../src/columns/factory.js";
import { NullableColumn } from "../../src/columns/nullable.js";
import { Float64Column } from "../../src/columns/numeric.js";
import { TupleColumn } from "../../src/columns/tuple.js";
import { DecodeError } from "../../src/errors.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function bytesOf(type: string, values: unknown[]): Uint8Array {
  const c = createColumn(type);
  for (const v of values) c.append(v);
  const w = new ByteWriter();
  c.writePrefix(w);
  c.encode(w);
  return w.finish().slice();
}

describe("geo types", () => {
  it("Point is Tuple(Float64, Float64) and keeps its name", () => {
    const c = createColumn("Point");
    expect(c).toBeInstanceOf(TupleColumn);
    expect(c.type).toBe("Point");
    const els = (c as TupleColumn).elements;
    expect(els.map((e) => e instanceof Float64Column)).toEqual([true, true]);
    // The server's bytes for CAST((1, 2) AS Point) (26.8).
    expect(hex(bytesOf("Point", [[1, 2]]))).toBe("000000000000f03f0000000000000040");
  });

  it.each([
    ["Ring", "Point"],
    ["LineString", "Point"],
    ["MultiLineString", "LineString"],
    ["Polygon", "Ring"],
    ["MultiPolygon", "Polygon"],
  ])("%s is an Array of %s and keeps its name", (type, inner) => {
    const c = createColumn(type) as ArrayColumn<unknown>;
    expect(c).toBeInstanceOf(ArrayColumn);
    expect(c.type).toBe(type);
    expect(c.inner.type).toBe(inner);
  });

  it("Ring has the server's bytes", () => {
    // CAST([(1, 2)] AS Ring) (26.8): offsets, then the x and y columns.
    expect(hex(bytesOf("Ring", [[[1, 2]]]))).toBe(
      "0100000000000000000000000000f03f0000000000000040",
    );
  });

  it("round-trips a MultiPolygon", () => {
    const value = [
      [
        [
          [0, 0],
          [1, 0],
          [1, 1],
        ],
        [],
      ],
      [],
    ];
    const out = createColumn("MultiPolygon");
    out.decode(new ByteReader(bytesOf("MultiPolygon", [value, []])), 2);
    expect(out.at(0)).toEqual(value);
    expect(out.at(1)).toEqual([]);
  });

  it("nests in Array and Nullable as the server allows", () => {
    expect(createColumn("Array(Point)").type).toBe("Array(Point)");
    expect(createColumn("Array(Polygon)").type).toBe("Array(Polygon)");
    const n = createColumn("Nullable(Point)");
    expect(n).toBeInstanceOf(NullableColumn);
    expect(n.type).toBe("Nullable(Point)");
    n.append(null);
    n.append([1.5, 2]);
    expect([n.at(0), n.at(1)]).toEqual([null, [1.5, 2]]);
    // Nullable(Ring) is refused by the server: Ring is an Array.
    expect(() => createColumn("Nullable(Ring)")).toThrow(DecodeError);
    expect(() => createColumn("LowCardinality(Point)")).toThrow(DecodeError);
  });

  it("takes no arguments", () => {
    expect(() => createColumn("Point(Float64)")).toThrow(DecodeError);
  });
});
