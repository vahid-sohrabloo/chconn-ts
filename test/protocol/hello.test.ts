import { describe, expect, it } from "vitest";
import { NeedMoreData } from "../../src/errors.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";
import { decodeServerHello, encodeAddendum, encodeClientHello } from "../../src/protocol/hello.js";

const utf8 = new TextEncoder();
const str = (s: string): number[] => {
  const b = utf8.encode(s);
  return [b.length, ...b];
};

describe("encodeClientHello", () => {
  it("writes the hello packet with revision 54464 (uvarint c0 a9 03)", () => {
    const w = new ByteWriter();
    encodeClientHello(w, {
      clientName: "chconn-ts",
      database: "default",
      user: "default",
      password: "",
    });
    const expected = [
      0x00,
      ...str("chconn-ts"),
      0x00, // major
      0x01, // minor
      0xc0,
      0xa9,
      0x03, // 54464
      ...str("default"),
      ...str("default"),
      ...str(""),
    ];
    expect([...w.finish()]).toEqual(expected);
  });
});

describe("decodeServerHello", () => {
  it("decodes a 54464 server hello with password rules and nonce", () => {
    const w = new ByteWriter();
    w.string("ClickHouse");
    w.uvarint(26);
    w.uvarint(8);
    w.uvarint(54464);
    w.string("UTC");
    w.string("ch");
    w.uvarint(3);
    w.uvarint(1); // one password rule
    w.string("pat");
    w.string("msg");
    w.u64(0x1122334455667788n); // nonce
    const buf = w.finish();
    const r = new ByteReader(buf);
    expect(decodeServerHello(r)).toEqual({
      name: "ClickHouse",
      major: 26,
      minor: 8,
      patch: 3,
      revision: 54464,
      timezone: "UTC",
      displayName: "ch",
    });
    expect(r.remaining()).toBe(0);
  });

  it("reads nothing gated above the negotiated revision for a newer server", () => {
    const w = new ByteWriter();
    w.string("ClickHouse");
    w.uvarint(26);
    w.uvarint(8);
    w.uvarint(54483); // newer than ours: min() applies, so 54471+ fields are NOT read
    w.string("UTC");
    w.string("ch");
    w.uvarint(3);
    w.uvarint(0); // no password rules
    w.u64(1n);
    const r = new ByteReader(w.finish());
    expect(decodeServerHello(r).revision).toBe(54483);
    expect(r.remaining()).toBe(0);
  });

  it("decodes an old server at revision 54060 without display name or patch", () => {
    const w = new ByteWriter();
    w.string("ClickHouse");
    w.uvarint(1);
    w.uvarint(1);
    w.uvarint(54060);
    w.string("Europe/Berlin");
    const r = new ByteReader(w.finish());
    expect(decodeServerHello(r)).toEqual({
      name: "ClickHouse",
      major: 1,
      minor: 1,
      patch: 0,
      revision: 54060,
      timezone: "Europe/Berlin",
      displayName: "",
    });
    expect(r.remaining()).toBe(0);
  });

  it("throws NeedMoreData on a truncated buffer", () => {
    const w = new ByteWriter();
    w.string("ClickHouse");
    w.uvarint(26);
    w.uvarint(8);
    w.uvarint(54464);
    w.string("UTC");
    const full = w.finish();
    expect(() => decodeServerHello(new ByteReader(full))).toThrow(NeedMoreData);
    expect(() => decodeServerHello(new ByteReader(full.subarray(0, 5)))).toThrow(NeedMoreData);
  });
});

describe("encodeAddendum", () => {
  it("writes the quota key at >= 54458 and nothing for older servers", () => {
    const a = new ByteWriter();
    encodeAddendum(a, 54464, "q");
    expect([...a.finish()]).toEqual(str("q"));
    const b = new ByteWriter();
    encodeAddendum(b, 54457, "q");
    expect(b.length).toBe(0);
  });

  it("negotiates min(54464, revision)", () => {
    const a = new ByteWriter();
    encodeAddendum(a, 54483, "");
    expect([...a.finish()]).toEqual([0]);
  });
});
