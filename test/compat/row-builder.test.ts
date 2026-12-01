// In a file of its own: the EvalError test turns code generation off for the rest of the module.
import { describe, expect, it, vi } from "vitest";
import { objectBuilder, rowBuilder, rowReader } from "../../src/compat/render/formats.js";
import type { Renderer } from "../../src/compat/render/json-text.js";

/** Renderers whose value is `values[i]` for every row, and the JSON text JSON.parse reads. */
function columns(keys: string[], values: unknown[]): { rs: Renderer[]; text: string } {
  const rs = values.map((v) => ({ value: () => v }) as unknown as Renderer);
  const text = `{${keys.map((k, i) => `${JSON.stringify(k)}:${JSON.stringify(values[i])}`).join(",")}}`;
  return { rs, text };
}

// Integer-like keys (ordered first, ascending), a duplicate, and keys Object.prototype has.
const KEYS = ["b", "2", "a", "__proto__", "1", "toString", "b", "hasOwnProperty", "constructor"];
const VALUES = [1, 2, 3, { p: 4 }, 5, 6, 7, 8, 9];

/** `got` has the own properties, in the order and with the values, that `JSON.parse(text)` has. */
function sameAsParse(got: unknown, text: string): void {
  const want = JSON.parse(text);
  expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
  expect(Reflect.ownKeys(got as object)).toEqual(Reflect.ownKeys(want));
  for (const k of Reflect.ownKeys(want)) {
    expect(Object.getOwnPropertyDescriptor(got, k)).toEqual(
      Object.getOwnPropertyDescriptor(want, k),
    );
  }
}

/** Column 0 has `fill` (counted in `fills`), column 1 only `value`: row i is [i, `s${i}`]. */
function chunkColumns(): { rs: Renderer[]; fills: number[] } {
  const fills: number[] = [];
  const filled = {
    value: (row: number) => row,
    fill: (out: unknown[], from: number, to: number) => {
      fills.push(from);
      for (let r = from; r < to; r++) out[r - from] = r;
    },
  };
  const plain = { value: (row: number) => `s${row}` };
  return { rs: [filled, plain] as unknown as Renderer[], fills };
}

const ROWS = 2500;
const want = (row: number) => [row, `s${row}`];

function rowReaderTests(): void {
  it("reads rows in order a chunk at a time, across chunk ends", () => {
    const { rs, fills } = chunkColumns();
    const value = rowReader(2)(rs, ROWS);
    for (let i = 0; i < ROWS; i++) expect(value(i)).toEqual(want(i));
    expect(fills).toEqual([0, 1024, 2048]);
  });

  it("builds a row read out of order alone, and objects keyed as rowBuilder's", () => {
    const { rs, fills } = chunkColumns();
    const value = rowReader(["a", "b"])(rs, ROWS);
    expect(value(10)).toEqual({ a: 10, b: "s10" });
    expect(value(5)).toEqual({ a: 5, b: "s5" });
    expect(value(2000)).toEqual({ a: 2000, b: "s2000" });
    expect(value(11)).toEqual({ a: 11, b: "s11" });
    expect(value(1034)).toEqual({ a: 1034, b: "s1034" });
    expect(value(1035)).toEqual({ a: 1035, b: "s1035" });
    expect(fills).toEqual([10, 1034]);
  });
}

describe("rowReader", rowReaderTests);

describe("rowBuilder", () => {
  it("builds objects as JSON.parse does, generated and as the fallback", () => {
    const { rs, text } = columns(KEYS, VALUES);
    sameAsParse(rowBuilder(KEYS)(rs, 0), text);
    sameAsParse(objectBuilder(KEYS)(rs, 0), text);
  });

  it("builds arrays of a count of values", () => {
    const { rs } = columns(["x", "y"], [1, "s"]);
    expect(rowBuilder(2)(rs, 0)).toEqual([1, "s"]);
  });

  it("stops generating code after new Function throws EvalError, and builds the same objects", () => {
    // A function, not an arrow: `new` on an arrow throws TypeError before the body runs.
    const refused = vi.fn(function refused() {
      throw new EvalError("Code generation from strings disallowed for this context");
    });
    vi.stubGlobal("Function", refused);
    try {
      const { rs, text } = columns(KEYS, VALUES);
      sameAsParse(rowBuilder(KEYS)(rs, 0), text);
      sameAsParse(rowBuilder(KEYS)(rs, 0), text);
      expect(rowBuilder(KEYS.length)(rs, 0)).toEqual(VALUES);
      expect(refused).toHaveBeenCalledTimes(1);
      const c = chunkColumns();
      const value = rowReader(2)(c.rs, ROWS);
      for (let i = 0; i < ROWS; i++) expect(value(i)).toEqual(want(i));
      const o = chunkColumns();
      expect(rowReader(["a", "b"])(o.rs, ROWS)(3)).toEqual({ a: 3, b: "s3" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
