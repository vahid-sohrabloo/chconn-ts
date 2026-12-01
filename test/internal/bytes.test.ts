import { describe, expect, it } from "vitest";
import { DecodeError } from "../../src/errors.js";
import { ByteReader, ByteWriter, NeedMoreData } from "../../src/internal/bytes.js";

function written(fn: (w: ByteWriter) => void): Uint8Array {
  const w = new ByteWriter();
  fn(w);
  return w.finish();
}

describe("uvarint", () => {
  it.each([0, 127, 128, 16383, 16384, 2 ** 32, Number.MAX_SAFE_INTEGER])("round-trips %d", (v) => {
    const buf = written((w) => w.uvarint(v));
    const r = new ByteReader(buf);
    expect(r.uvarint()).toBe(v);
    expect(r.remaining()).toBe(0);
  });

  it("matches LEB128 bytes", () => {
    expect([...written((w) => w.uvarint(300))]).toEqual([0xac, 0x02]);
  });
});

describe("little-endian ints", () => {
  it("encodes u32 little-endian", () => {
    expect([...written((w) => w.u32(0x01020304))]).toEqual([4, 3, 2, 1]);
  });

  it("encodes i64(-1n) as eight 0xff bytes", () => {
    expect([...written((w) => w.i64(-1n))]).toEqual(Array(8).fill(0xff));
  });

  it("round-trips u64 max", () => {
    const buf = written((w) => w.u64(2n ** 64n - 1n));
    expect(new ByteReader(buf).u64()).toBe(2n ** 64n - 1n);
  });

  it("round-trips the other widths", () => {
    const buf = written((w) => {
      w.u8(200);
      w.u16(65000);
      w.i32(-5);
      w.i64(-(2n ** 63n));
    });
    const r = new ByteReader(buf);
    expect(r.u8()).toBe(200);
    expect(r.u16()).toBe(65000);
    expect(r.i32()).toBe(-5);
    expect(r.i64()).toBe(-(2n ** 63n));
  });
});

describe("string", () => {
  it.each(["", "héllo", "😀"])("round-trips %j", (s) => {
    const buf = written((w) => w.string(s));
    const r = new ByteReader(buf);
    expect(r.string()).toBe(s);
  });

  it("prefixes the UTF-8 byte length, not the character count", () => {
    const buf = written((w) => w.string("héllo"));
    expect(buf[0]).toBe(6);
    expect(written((w) => w.string("😀"))[0]).toBe(4);
  });

  it("stringBytes returns the raw bytes", () => {
    const buf = written((w) => w.string("hi"));
    expect([...new ByteReader(buf).stringBytes()]).toEqual([0x68, 0x69]);
  });
});

describe("reader underflow", () => {
  const cases: [string, Uint8Array, (r: ByteReader) => unknown][] = [
    ["u8", new Uint8Array(0), (r) => r.u8()],
    ["uvarint", new Uint8Array([0x80]), (r) => r.uvarint()],
    ["u16", new Uint8Array(1), (r) => r.u16()],
    ["u32", new Uint8Array(3), (r) => r.u32()],
    ["i32", new Uint8Array(3), (r) => r.i32()],
    ["u64", new Uint8Array(7), (r) => r.u64()],
    ["i64", new Uint8Array(7), (r) => r.i64()],
    ["bytes", new Uint8Array(2), (r) => r.bytes(3)],
    ["string", new Uint8Array([5, 1, 2]), (r) => r.string()],
    ["stringBytes", new Uint8Array([5, 1, 2]), (r) => r.stringBytes()],
  ];

  it.each(cases)("%s throws NeedMoreData and leaves offset unchanged", (_name, buf, read) => {
    const r = new ByteReader(buf);
    expect(() => read(r)).toThrow(NeedMoreData);
    expect(r.offset).toBe(0);
  });
});

describe("ByteReader", () => {
  it("bytes returns a subarray without copying", () => {
    const buf = new Uint8Array([1, 2, 3, 4]);
    const r = new ByteReader(buf, 1);
    const b = r.bytes(2);
    expect([...b]).toEqual([2, 3]);
    expect(b.buffer).toBe(buf.buffer);
    expect(r.offset).toBe(3);
  });

  it("respects a subarray's byteOffset", () => {
    const whole = new Uint8Array([9, 9, 4, 3, 2, 1]);
    expect(new ByteReader(whole.subarray(2)).u32()).toBe(0x01020304);
  });
});

describe("ByteWriter", () => {
  it("grows past initialSize", () => {
    const w = new ByteWriter(4);
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    w.bytes(chunk);
    expect(w.length).toBe(chunk.length);
    expect(w.finish()).toEqual(chunk);
  });

  it("reserve returns a writable view and advances length", () => {
    const w = new ByteWriter(1);
    const view = w.reserve(3);
    view.set([1, 2, 3]);
    expect(w.length).toBe(3);
    expect([...w.finish()]).toEqual([1, 2, 3]);
  });

  it("reset clears the content", () => {
    const w = new ByteWriter();
    w.u32(1);
    w.reset();
    expect(w.length).toBe(0);
    w.u8(5);
    expect([...w.finish()]).toEqual([5]);
  });
});

describe("ByteReader.skip/buffer", () => {
  it("skip returns the start position and advances", () => {
    const buf = Uint8Array.of(1, 2, 3, 4);
    const r = new ByteReader(buf, 1);
    expect(r.skip(2)).toBe(1);
    expect(r.offset).toBe(3);
    expect(r.buffer).toBe(buf);
  });

  it("skip is atomic on underflow", () => {
    const r = new ByteReader(Uint8Array.of(1, 2), 1);
    expect(() => r.skip(2)).toThrow(NeedMoreData);
    expect(r.offset).toBe(1);
  });
});

describe("ByteReader hardening", () => {
  it("rejects a varint longer than 10 bytes", () => {
    const buf = new Uint8Array(11).fill(0x80);
    buf[10] = 0;
    const r = new ByteReader(buf);
    expect(() => r.uvarint()).toThrow(DecodeError);
    expect(r.offset).toBe(0);
  });

  it("rejects a varint above MAX_SAFE_INTEGER", () => {
    const buf = written((w) => {
      w.u8(0xff);
      for (let i = 0; i < 7; i++) w.u8(0xff);
      w.u8(0x7f);
    });
    expect(() => new ByteReader(buf).uvarint()).toThrow(DecodeError);
  });

  it("still asks for more data when the buffer ends mid-varint", () => {
    expect(() => new ByteReader(new Uint8Array(9).fill(0x80)).uvarint()).toThrow(NeedMoreData);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("bytes/skip reject n=%d", (n) => {
    const r = new ByteReader(new Uint8Array(4));
    expect(() => r.bytes(n)).toThrow(DecodeError);
    expect(() => r.skip(n)).toThrow(DecodeError);
    expect(r.offset).toBe(0);
  });
});
