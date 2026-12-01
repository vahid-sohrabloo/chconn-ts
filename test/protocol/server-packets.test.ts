import { describe, expect, it } from "vitest";
import { createColumn } from "../../src/columns/factory.js";
import { encodeFrame } from "../../src/compress/frame.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { errorCodeNames } from "../../src/errors/codes.js";
import { ChconnError, DecodeError, NeedMoreData, ProtocolError } from "../../src/errors.js";
import { type Block, decodeBlock, encodeBlock } from "../../src/format/block.js";
import { StreamDecoder } from "../../src/format/stream-decoder.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";
import {
  decodeServerMessage,
  type PacketContext,
  type ServerMessage,
  serverMessageOf,
} from "../../src/protocol/server-packets.js";
import { prng } from "../compress/helpers.js";

const REV = 54464;
const ctx: PacketContext = { revision: REV, compression: false };

const utf8 = new TextEncoder();
const str = (s: string): number[] => {
  const b = utf8.encode(s);
  return [b.length, ...b];
};
const u32 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24];
/** BlockInfo as ClickHouse writes it: is_overflows 0, bucket_num -1, terminator. */
const BLOCK_INFO = [0x01, 0x00, 0x02, 0xff, 0xff, 0xff, 0xff, 0x00];

const decode = (bytes: number[] | Uint8Array, c: PacketContext = ctx): ServerMessage =>
  decodeServerMessage(new ByteReader(Uint8Array.from(bytes)), c);

const summary = (b: Block) => ({
  rows: b.rows,
  names: b.names,
  types: b.columns.map((c) => c.type),
  values: b.columns.map((c) => Array.from({ length: c.length }, (_, i) => c.at(i))),
});

/** Comparable form of a message (Block and Error instances flattened). */
function plain(m: ServerMessage): unknown {
  if ("block" in m) return { kind: m.kind, block: summary(m.block) };
  if (m.kind === "exception") return { kind: m.kind, code: m.error.code, msg: m.error.message };
  return m;
}

// --- hand-built packets at revision 54464 ---------------------------------------------------

const HELLO = [
  0x00,
  ...str("ClickHouse"),
  26, // major
  8, // minor
  0xc0,
  0xa9,
  0x03, // revision 54464
  ...str("UTC"), // timezone (>= 54058)
  ...str("ch1"), // display name (>= 54372)
  3, // patch (>= 54401)
  0, // password complexity rules (>= 54461)
  1,
  2,
  3,
  4,
  5,
  6,
  7,
  8, // nonce (>= 54462)
];

const HEADER_BLOCK = [0x01, ...str(""), ...BLOCK_INFO, 1, 0, ...str("1"), ...str("UInt8"), 0];
const ROW_BLOCK = [0x01, ...str(""), ...BLOCK_INFO, 1, 1, ...str("1"), ...str("UInt8"), 0, 1];
const EMPTY_BLOCK = [0x01, ...str(""), ...BLOCK_INFO, 0, 0];

const PROGRESS = [
  0x03,
  1, // read_rows
  1, // read_bytes
  0, // total_rows_to_read
  0, // total_bytes_to_read (>= 54463)
  0, // written_rows (>= 54420)
  0, // written_bytes
  0xb9,
  0x60, // elapsed_ns 12345 (>= 54460)
];

// rows, blocks, bytes, applied_limit, rows_before_limit, calculated (no 54469 aggregation fields)
const PROFILE_INFO = [0x06, 1, 1, 1, 0, 0, 0];

const PROFILE_EVENTS = [
  0x0e,
  ...str(""),
  ...BLOCK_INFO,
  6,
  1,
  ...str("host_name"),
  ...str("String"),
  0,
  ...str("h"),
  ...str("current_time"),
  ...str("DateTime"),
  0,
  ...u32(1700000000),
  ...str("thread_id"),
  ...str("UInt64"),
  0,
  7,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  ...str("type"),
  ...str("Int8"),
  0,
  1,
  ...str("name"),
  ...str("String"),
  0,
  ...str("SelectedRows"),
  ...str("value"),
  ...str("Int64"),
  0,
  1,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
];

const SELECT_1 = [
  ...HELLO,
  ...HEADER_BLOCK,
  ...ROW_BLOCK,
  ...PROGRESS,
  ...PROFILE_INFO,
  ...PROFILE_EVENTS,
  ...EMPTY_BLOCK,
  0x05,
];

function exceptionBytes(
  chain: { code: number; name: string; message: string; stack: string }[],
): number[] {
  const out: number[] = [0x02];
  chain.forEach((e, i) => {
    const code = new Uint8Array(4);
    new DataView(code.buffer).setInt32(0, e.code, true);
    out.push(...code, ...str(e.name), ...str(e.message), ...str(e.stack));
    out.push(i < chain.length - 1 ? 1 : 0);
  });
  return out;
}

describe("decodeServerMessage", () => {
  it("decodes hello", () => {
    expect(decode(HELLO)).toEqual({
      kind: "hello",
      info: {
        name: "ClickHouse",
        major: 26,
        minor: 8,
        patch: 3,
        revision: 54464,
        timezone: "UTC",
        displayName: "ch1",
      },
    });
  });

  it("decodes a data block with BlockInfo and has_custom", () => {
    expect(plain(decode(ROW_BLOCK))).toEqual({
      kind: "data",
      block: { rows: 1, names: ["1"], types: ["UInt8"], values: [[1]] },
    });
  });

  it("decodes data into the given columns, and totals/extremes into fresh ones", () => {
    const into = [createColumn("UInt8")];
    const data = decode(ROW_BLOCK, { ...ctx, into });
    expect(data.kind === "data" && data.block.columns[0]).toBe(into[0]);
    for (const [code, kind] of [
      [0x07, "totals"],
      [0x08, "extremes"],
    ] as const) {
      const m = decode([code, ...ROW_BLOCK.slice(1)], { ...ctx, into });
      expect(m.kind).toBe(kind);
      expect("block" in m && m.block.columns[0]).not.toBe(into[0]);
      expect(plain(m)).toEqual({
        kind,
        block: { rows: 1, names: ["1"], types: ["UInt8"], values: [[1]] },
      });
    }
  });

  it("skips out_of_order_buckets (BlockInfo field 3)", () => {
    const bytes = [0x01, ...str("t"), 3, 2, 1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0];
    expect(plain(decode(bytes))).toEqual({
      kind: "data",
      block: { rows: 0, names: [], types: [], values: [] },
    });
  });

  it("decodes a compressed data block (table name raw, the rest in frames)", () => {
    const body = Uint8Array.from(ROW_BLOCK.slice(2));
    const bytes = [0x01, ...str(""), ...encodeFrame(body.subarray(0, 4), "lz4")];
    bytes.push(...encodeFrame(body.subarray(4), "none"));
    const m = decode(bytes, { ...ctx, compression: true });
    expect(plain(m)).toEqual(plain(decode(ROW_BLOCK)));
  });

  it("caps a compressed block at ctx.maxBlockBytes", () => {
    const body = Uint8Array.from(ROW_BLOCK.slice(2));
    const bytes = [0x01, ...str(""), ...encodeFrame(body, "lz4")];
    const c = { ...ctx, compression: true };
    expect(plain(decode(bytes, { ...c, maxBlockBytes: body.length }))).toEqual(
      plain(decode(ROW_BLOCK)),
    );
    expect(() => decode(bytes, { ...c, maxBlockBytes: body.length - 1 })).toThrow(DecodeError);
  });

  it("decodes a nested exception chain into cause", () => {
    const m = decode(
      exceptionBytes([
        {
          code: 60,
          name: "DB::Exception",
          message: "DB::Exception: Table default.x does not exist",
          stack: "st1",
        },
        { code: 395, name: "DB::Exception", message: "inner", stack: "st2" },
      ]),
    );
    if (m.kind !== "exception") throw new Error(m.kind);
    const e = m.error;
    expect(e).toBeInstanceOf(ClickHouseError);
    expect(e).toBeInstanceOf(ChconnError);
    expect(e.code).toBe(60);
    expect(e.codeName).toBe("UNKNOWN_TABLE");
    expect(e.serverName).toBe("DB::Exception");
    expect(e.message).toBe("Table default.x does not exist");
    expect(e.stackTrace).toBe("st1");
    expect(e.cause?.code).toBe(395);
    expect(e.cause?.codeName).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
    expect(e.cause?.message).toBe("inner");
    expect(e.cause?.cause).toBeUndefined();
  });

  it("keeps each message untrimmed but for the one space after the name, for the compat layer", () => {
    const m = decode(
      exceptionBytes([
        { code: 457, name: "DB::Exception", message: "DB::Exception: parsed: ", stack: "" },
        { code: 1, name: "N", message: "  inner\n", stack: "" },
      ]),
    );
    if (m.kind !== "exception") throw new Error(m.kind);
    expect(m.error.message).toBe("parsed:");
    expect(serverMessageOf(m.error)).toBe("parsed: ");
    expect(serverMessageOf(m.error.cause as ClickHouseError)).toBe(" inner\n");
    expect(
      serverMessageOf(
        new ClickHouseError({ code: 1, serverName: "", message: "", stackTrace: "" }),
      ),
    ).toBeUndefined();
  });

  it("decodes a very deep exception chain without overflowing the stack", () => {
    const one = { code: 1, name: "N", message: "m", stack: "" };
    const m = decode(exceptionBytes(Array.from({ length: 100_000 }, () => one)));
    let depth = 0;
    for (let e = m.kind === "exception" ? m.error : undefined; e; e = e.cause) depth++;
    expect(depth).toBe(100_000);
  });

  it("decodes progress with every field gated <= 54464", () => {
    expect(decode(PROGRESS)).toEqual({
      kind: "progress",
      progress: {
        readRows: 1n,
        readBytes: 1n,
        totalRowsToRead: 0n,
        totalBytesToRead: 0n,
        writtenRows: 0n,
        writtenBytes: 0n,
        elapsedNs: 12345n,
      },
    });
  });

  it("decodes progress values beyond 2^53", () => {
    const big = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]; // 2^64 - 1
    const m = decode([0x03, ...big, 0, 0, 0, 0, 0, 0]);
    expect(m.kind === "progress" && m.progress.readRows).toBe(2n ** 64n - 1n);
  });

  it("decodes progress at an older revision without the newer fields", () => {
    expect(decode([0x03, 5, 6, 7, 8, 9], { ...ctx, revision: 54420 })).toEqual({
      kind: "progress",
      progress: {
        readRows: 5n,
        readBytes: 6n,
        totalRowsToRead: 7n,
        totalBytesToRead: 0n,
        writtenRows: 8n,
        writtenBytes: 9n,
        elapsedNs: 0n,
      },
    });
  });

  it("decodes profile info", () => {
    expect(decode([0x06, 3, 2, 0x80, 0x01, 1, 9, 1])).toEqual({
      kind: "profileInfo",
      info: {
        rows: 3n,
        blocks: 2n,
        bytes: 128n,
        appliedLimit: true,
        rowsBeforeLimit: 9n,
        calculatedRowsBeforeLimit: true,
      },
    });
  });

  it("decodes pong, end, table columns and timezone update", () => {
    expect(decode([0x04])).toEqual({ kind: "pong" });
    expect(decode([0x05])).toEqual({ kind: "end" });
    expect(decode([0x0b, ...str("t"), ...str("columns format version: 1")])).toEqual({
      kind: "tableColumns",
      table: "t",
      description: "columns format version: 1",
    });
    expect(decode([0x11, ...str("Europe/Berlin")])).toEqual({
      kind: "timezone",
      timezone: "Europe/Berlin",
    });
  });

  it("decodes profile events and log blocks raw, even with compression on", () => {
    const c = { ...ctx, compression: true, into: [createColumn("UInt8")] };
    expect(plain(decode(PROFILE_EVENTS, c))).toEqual({
      kind: "profileEvents",
      block: {
        rows: 1,
        names: ["host_name", "current_time", "thread_id", "type", "name", "value"],
        types: ["String", "DateTime", "UInt64", "Int8", "String", "Int64"],
        values: [["h"], [new Date(1700000000 * 1000)], [7n], [1], ["SelectedRows"], [1n]],
      },
    });
    const log = [0x0a, ...str(""), ...BLOCK_INFO, 1, 1, ...str("text"), ...str("String"), 0];
    log.push(...str("hello"));
    expect(plain(decode(log, c))).toEqual({
      kind: "log",
      block: { rows: 1, names: ["text"], types: ["String"], values: [["hello"]] },
    });
  });

  it("decodes the SELECT 1 server stream, whole and at every cut point", () => {
    const run = (chunks: Uint8Array[]) => {
      const dec = new StreamDecoder((r) => plain(decodeServerMessage(r, ctx)));
      const out: unknown[] = [];
      for (const c of chunks) out.push(...dec.push(c));
      out.push(...dec.end());
      return out;
    };
    const bytes = Uint8Array.from(SELECT_1);
    const whole = run([bytes]);
    expect(whole.map((m) => (m as { kind: string }).kind)).toEqual([
      "hello",
      "data",
      "data",
      "progress",
      "profileInfo",
      "profileEvents",
      "data",
      "end",
    ]);
    expect(whole[1]).toEqual({
      kind: "data",
      block: { rows: 0, names: ["1"], types: ["UInt8"], values: [[]] },
    });
    expect(whole[2]).toEqual({
      kind: "data",
      block: { rows: 1, names: ["1"], types: ["UInt8"], values: [[1]] },
    });
    for (let cut = 0; cut <= bytes.length; cut++) {
      expect(run([bytes.subarray(0, cut), bytes.subarray(cut)])).toEqual(whole);
    }
  });

  it("throws NeedMoreData on every truncated prefix and restores the offset", () => {
    const exception = exceptionBytes([
      { code: 1, name: "a", message: "b", stack: "c" },
      { code: 2, name: "d", message: "e", stack: "f" },
    ]);
    for (const packet of [HELLO, ROW_BLOCK, PROGRESS, PROFILE_INFO, PROFILE_EVENTS, exception]) {
      for (let n = 0; n < packet.length; n++) {
        const r = new ByteReader(Uint8Array.from(packet.slice(0, n)));
        expect(() => decodeServerMessage(r, ctx)).toThrow(NeedMoreData);
        expect(r.offset).toBe(0);
      }
    }
  });

  it("throws ProtocolError on unknown or unsupported packets", () => {
    for (const code of [9, 12, 13, 15, 16, 18, 200]) {
      expect(() => decode([code, 0, 0, 0])).toThrow(ProtocolError);
    }
  });

  it("throws DecodeError on an unknown BlockInfo field", () => {
    expect(() => decode([0x01, ...str(""), 4, 0, 0, 0, 0])).toThrow(DecodeError);
  });

  it("throws DecodeError on custom serialization", () => {
    const bytes = ROW_BLOCK.slice();
    bytes[bytes.length - 2] = 1; // has_custom
    expect(() => decode(bytes)).toThrow(new DecodeError("custom serialization is not supported"));
  });

  it("throws only library errors on corrupted streams", () => {
    const next = prng(7);
    for (let i = 0; i < 3000; i++) {
      const bytes = Uint8Array.from(SELECT_1);
      for (let k = 1 + (next() % 4); k > 0; k--) bytes[next() % bytes.length] = next() & 0xff;
      const r = new ByteReader(bytes);
      try {
        while (r.remaining() > 0) decodeServerMessage(r, ctx);
      } catch (e) {
        if (!(e instanceof ChconnError || e instanceof NeedMoreData)) throw e;
      }
    }
  });
});

describe("decodeBlock / encodeBlock options", () => {
  it("encodeBlock writes BlockInfo and has_custom, and decodeBlock reads them back", () => {
    const col = createColumn("UInt8");
    col.append(1);
    const w = new ByteWriter();
    const o = { blockInfo: true, customSerialization: true };
    encodeBlock(w, { "1": col }, o);
    const bytes = w.finish();
    expect([...bytes]).toEqual(ROW_BLOCK.slice(2));
    expect(summary(decodeBlock(new ByteReader(bytes), undefined, o))).toEqual({
      rows: 1,
      names: ["1"],
      types: ["UInt8"],
      values: [[1]],
    });
  });

  it("has_custom is written and read for a 0-row block too", () => {
    const w = new ByteWriter();
    const o = { blockInfo: true, customSerialization: true };
    encodeBlock(w, { "1": createColumn("UInt8") }, o);
    expect([...w.finish()]).toEqual(HEADER_BLOCK.slice(2));
  });
});

describe("errorCodeNames", () => {
  it("maps codes to upstream names", () => {
    expect(errorCodeNames.get(60)).toBe("UNKNOWN_TABLE");
    expect(errorCodeNames.get(395)).toBe("FUNCTION_THROW_IF_VALUE_IS_NON_ZERO");
    expect(errorCodeNames.get(0)).toBe("OK");
    expect(errorCodeNames.size).toBe(602);
  });
});
