import { describe, expect, it } from "vitest";
import {
  JSON_CHUNK_SIZE,
  jsonInsert,
  jsonRowsText,
  serializeJsonRows,
} from "../../src/client/json-rows.js";
import { createColumn } from "../../src/columns/factory.js";

const utf8 = new TextDecoder();

async function chunks(values: Parameters<typeof serializeJsonRows>[0]): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for await (const c of serializeJsonRows(values)) out.push(c);
  return out;
}

async function text(values: Parameters<typeof serializeJsonRows>[0]): Promise<string> {
  return (await chunks(values)).map((c) => utf8.decode(c, { stream: true })).join("");
}

async function rejection(values: Parameters<typeof serializeJsonRows>[0]): Promise<Error> {
  try {
    await text(values);
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

async function* agen<T>(items: T[]): AsyncGenerator<T> {
  for (const i of items) yield i;
}

describe("serializeJsonRows", () => {
  it("writes one compact JSON object per line", async () => {
    expect(
      await text([
        { a: 1, b: "x" },
        { a: 2, b: 'q"\n\\' },
      ]),
    ).toBe('{"a":1,"b":"x"}\n{"a":2,"b":"q\\"\\n\\\\"}\n');
    expect(await text([])).toBe("");
  });

  it("writes bigint as a number literal at any depth, without losing precision", async () => {
    const row = {
      a: 1n,
      b: { c: [2n, -3n], d: { e: 18446744073709551615n } },
      f: -170141183460469231731687303715884105728n,
    };
    expect(await text([row])).toBe(
      '{"a":1,"b":{"c":[2,-3],"d":{"e":18446744073709551615}},"f":-170141183460469231731687303715884105728}\n',
    );
  });

  it("writes nested arrays and objects, null, booleans and numbers", async () => {
    const row = {
      a: [
        [1, 2],
        [3, [4]],
      ],
      m: { k: { x: [true, false, null] } },
      n: -1.5e-7,
      z: -0,
      e: {},
      l: [],
    };
    expect(await text([row])).toBe(
      '{"a":[[1,2],[3,[4]]],"m":{"k":{"x":[true,false,null]}},"n":-1.5e-7,"z":0,"e":{},"l":[]}\n',
    );
  });

  it("writes a Date as its ISO string", async () => {
    const t = new Date(Date.UTC(2024, 4, 6, 7, 8, 9, 123));
    expect(await text([{ t, a: [t] }])).toBe(
      '{"t":"2024-05-06T07:08:09.123Z","a":["2024-05-06T07:08:09.123Z"]}\n',
    );
    const e = await rejection([{ t: new Date(Number.NaN) }]);
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toContain("values[0].t");
  });

  it("leaves out undefined fields", async () => {
    expect(await text([{ a: undefined, b: 1, c: { d: undefined } }])).toBe('{"b":1,"c":{}}\n');
  });

  it("accepts objects without a prototype and escapes keys", async () => {
    const row = Object.assign(Object.create(null) as object, { 'we"ird': 1 });
    expect(await text([row])).toBe('{"we\\"ird":1}\n');
  });

  it("passes a string through unchanged (no newline is added)", async () => {
    const s = '{"a":1}\n{"a":"é€😀"}';
    expect(await text(s)).toBe(s);
    expect(await text("")).toBe("");
  });

  it("reads an AsyncIterable", async () => {
    expect(await text(agen([{ a: 1n }, { a: 2 }]))).toBe('{"a":1}\n{"a":2}\n');
  });

  it("sends chunks of 64 KiB (the last may be shorter)", async () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ i, s: "é€😀".repeat(i % 7) }));
    const expected = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
    for (const source of [rows, agen(rows)]) {
      const out = await chunks(source);
      expect(out.length).toBeGreaterThan(2);
      for (const c of out.slice(0, -1)) expect(c.length).toBe(JSON_CHUNK_SIZE);
      expect(out.at(-1)?.length).toBeLessThanOrEqual(JSON_CHUNK_SIZE);
      expect(utf8.decode(Buffer.concat(out))).toBe(expected);
    }
    // A string is cut on character boundaries, into the same sizes.
    const big = "😀é".repeat(50_000);
    const out = await chunks(big);
    for (const c of out.slice(0, -1)) expect(c.length).toBeGreaterThan(JSON_CHUNK_SIZE - 4);
    expect(utf8.decode(Buffer.concat(out))).toBe(big);
  });

  it("does not read the whole source before the first chunk", async () => {
    let pulled = 0;
    async function* source(): AsyncGenerator<object> {
      for (let i = 0; i < 1_000_000; i++) {
        pulled++;
        yield { i, s: "x".repeat(100) };
      }
    }
    const it = serializeJsonRows(source())[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.value?.length).toBe(JSON_CHUNK_SIZE);
    expect(pulled).toBeLessThan(1_000);
    await it.return?.();
  });

  it("rejects values JSON cannot carry, naming the path", async () => {
    const cases: [object, string][] = [
      [{ a: new Map() }, "values[0].a"],
      [{ a: new Set() }, "values[0].a"],
      [{ a: new Uint8Array(1) }, "values[0].a"],
      [{ a: { b: () => 1 } }, "values[0].a.b"],
      [{ a: [Symbol("s")] }, "values[0].a[0]"],
      [{ a: Number.NaN }, "values[0].a"],
      [{ a: [1, Number.POSITIVE_INFINITY] }, "values[0].a[1]"],
      [{ a: [undefined] }, "values[0].a[0]"],
      [{ a: new (class X {})() }, "values[0].a"],
      [{ "b c": 1n, "d e": { f: new Map() } }, 'values[0]["d e"].f'],
    ];
    for (const [row, path] of cases) {
      const e = await rejection([row]);
      expect(e, path).toBeInstanceOf(RangeError);
      expect(e.message, path).toContain(path);
    }
  });

  it("rejects a value with toJSON instead of calling it", async () => {
    class Money {
      toJSON(): string {
        return "1.00";
      }
    }
    const e = await rejection([{ a: new Money() }]);
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toContain("values[0].a");
    // A plain object's own toJSON field is a function: rejected too, never called.
    let called = false;
    const plain = {
      toJSON: () => {
        called = true;
        return 1;
      },
    };
    const e2 = await rejection([{ a: plain }]);
    expect(e2).toBeInstanceOf(RangeError);
    expect(e2.message).toContain("values[0].a.toJSON");
    expect(called).toBe(false);
  });

  it("rejects rows that are not plain objects, naming the row", async () => {
    for (const row of [1, "s", null, [1], new Map()]) {
      const e = await rejection([{ a: 1 }, row as object]);
      expect(e).toBeInstanceOf(RangeError);
      expect(e.message).toContain("values[1]");
    }
  });

  it("rejects a circular value", async () => {
    const row: Record<string, unknown> = { a: 1 };
    row.self = { inner: row };
    const e = await rejection([row]);
    expect(e).toBeInstanceOf(RangeError);
    expect(e.message).toContain("circular");
    expect(e.message).toContain("values[0].self.inner");
    // The same object twice, not nested, is not circular.
    const shared = { x: 1 };
    expect(await text([{ a: shared, b: [shared] }])).toBe('{"a":{"x":1},"b":[{"x":1}]}\n');
  });
});

describe("jsonRowsText", () => {
  it("is the serialized text, for in-memory values", async () => {
    const rows = [{ a: 1n, t: new Date(0) }, { b: [1, 2] }];
    expect(jsonRowsText(rows)).toBe(await text(rows));
    expect(jsonRowsText('{"a":1}')).toBe('{"a":1}');
    expect(() => jsonRowsText([{ a: new Map() }])).toThrow(RangeError);
  });
});

describe("jsonInsert", () => {
  it("tells a JSONEachRow insert from a columns record", () => {
    const values = [{ a: 1 }];
    expect(jsonInsert({ format: "JSONEachRow", values })).toEqual({
      format: "JSONEachRow",
      values,
    });
    // Columns named `format` and `values` are still columns.
    const columns = { format: createColumn("String"), values: createColumn("UInt8") };
    expect(jsonInsert(columns)).toBeUndefined();
    expect(jsonInsert({})).toBeUndefined();
  });

  it("rejects another format, or missing values", () => {
    expect(() => jsonInsert({ format: "CSV", values: "1,2" } as never)).toThrow(
      /JSONEachRow, not CSV/,
    );
    expect(() => jsonInsert({ format: "JSONEachRow" } as never)).toThrow(RangeError);
    expect(() => jsonInsert({ format: "JSONEachRow", values: 5 } as never)).toThrow(RangeError);
  });
});
