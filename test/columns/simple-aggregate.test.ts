import { describe, expect, it } from "vitest";
import { LowCardinalityColumn } from "../../src/columns/low-cardinality.js";
import { NullableColumn } from "../../src/columns/nullable.js";
import { Int32Column, UInt64Column } from "../../src/columns/numeric.js";
import { SimpleAggregateFunctionColumn } from "../../src/columns/simple-aggregate.js";
import { StringColumn } from "../../src/columns/string.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";
import { roundTrip } from "./helpers.js";

describe("SimpleAggregateFunctionColumn", () => {
  it("keeps the full type and encodes exactly as its argument type", () => {
    const make = () => new SimpleAggregateFunctionColumn("sum", new UInt64Column());
    const { bytes, decoded } = roundTrip(make, [1n, 18446744073709551615n]);
    const plain = roundTrip(() => new UInt64Column(), [1n, 18446744073709551615n]);
    expect(bytes).toEqual(plain.bytes);
    expect(decoded.type).toBe("SimpleAggregateFunction(sum, UInt64)");
    expect(decoded.at(1)).toBe(18446744073709551615n);
    expect((decoded as SimpleAggregateFunctionColumn<bigint>).inner).toBeInstanceOf(UInt64Column);
  });

  it("forwards prefixes, defaults, truncate and reset", () => {
    const make = () =>
      new SimpleAggregateFunctionColumn("anyLast", new LowCardinalityColumn(new StringColumn()));
    const c = make();
    c.append("a");
    c.appendDefault();
    c.append("b");
    expect(c.length).toBe(3);
    const w = new ByteWriter();
    c.writePrefix(w);
    c.encode(w);
    const out = make();
    const r = new ByteReader(w.finish().slice());
    out.readPrefix(r);
    out.decode(r, 3);
    expect([out.at(0), out.at(1), out.at(2)]).toEqual(["a", "", "b"]);
    out.truncate(1);
    expect(out.length).toBe(1);
    out.reset();
    expect(out.length).toBe(0);
  });

  it("wraps a Nullable argument", () => {
    const c = new SimpleAggregateFunctionColumn("max", new NullableColumn(new Int32Column()));
    c.append(null);
    c.append(-3);
    expect(c.type).toBe("SimpleAggregateFunction(max, Nullable(Int32))");
    expect([c.at(0), c.at(1)]).toEqual([null, -3]);
  });
});
