import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  errorBodyText,
  parseHttpError,
  splitStreamException,
} from "../../src/client/http-errors.js";
import { encodeFrame } from "../../src/compress/frame.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { DecodeError } from "../../src/errors.js";
import { decodeBlock } from "../../src/format/block.js";
import { ByteReader } from "../../src/internal/bytes.js";

// Responses captured from ClickHouse 26.8 with curl (testdata/http/<name>.json holds the query,
// status and headers; see the task 2 report for how each was produced).
function fixture(name: string): {
  status: number;
  headers: Headers;
  body: Uint8Array;
  tcpMessage?: string;
} {
  const dir = new URL("../../testdata/http/", import.meta.url);
  const meta = JSON.parse(readFileSync(new URL(`${name}.json`, dir), "utf8")) as {
    status: number;
    headers: Record<string, string>;
    tcp_message?: string;
  };
  const body = new Uint8Array(readFileSync(new URL(`${name}.body`, dir)));
  const f = { status: meta.status, headers: new Headers(meta.headers), body };
  return meta.tcp_message === undefined ? f : { ...f, tcpMessage: meta.tcp_message };
}

const THROW_IF = (n: number, t: string) =>
  `Value passed to 'throwIf' function is non-zero: while executing 'FUNCTION throwIf(equals(__table1.number, ${n}_${t}) :: 0) -> throwIf(equals(__table1.number, ${n}_${t})) UInt8 : 1'`;

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function* chunked(body: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < body.length; i += size) yield body.slice(i, i + size);
}

async function collect(
  headers: Headers,
  source: AsyncIterable<Uint8Array>,
  compressed: boolean,
): Promise<{ data: Uint8Array; error: ClickHouseError | undefined }> {
  const split = splitStreamException(headers, source, compressed);
  const parts: Uint8Array[] = [];
  for await (const c of split.chunks) parts.push(c);
  return { data: concat(parts), error: split.error };
}

/** Decodes HTTP Native blocks (no BlockInfo); throws unless `data` ends on a block boundary. */
function nativeRows(data: Uint8Array): number[] {
  const r = new ByteReader(data);
  const rows: number[] = [];
  while (r.offset < data.length) rows.push(decodeBlock(r).rows);
  return rows;
}

const SIZES = [1, 7, 100, 4096, 1 << 20];

const enc = new TextEncoder();
const TAG = "abcdefghijklmnop";
const tagged = new Headers({ "X-ClickHouse-Exception-Tag": TAG });
/** A complete trailer for `message` (which ends with its newline), as 26.8 writes it. */
const trailerFor = (message: string) => {
  const m = enc.encode(message);
  return concat([
    enc.encode(`\r\n__exception__\r\n${TAG}\r\n`),
    m,
    enc.encode(`${m.length} ${TAG}\r\n__exception__\r\n`),
  ]);
};

describe("parseHttpError", () => {
  it("parses an error response like the TCP exception", () => {
    const f = fixture("error-unknown-table");
    const e = parseHttpError(f.status, f.headers, new TextDecoder().decode(f.body));
    expect(e).toBeInstanceOf(ClickHouseError);
    expect(e.code).toBe(60);
    expect(e.codeName).toBe("UNKNOWN_TABLE");
    expect(e.serverName).toBe("DB::Exception");
    // The same text the TCP exception carries: no "Code:" prefix, code name or version.
    expect(e.message).toBe(
      "Unknown table expression identifier 'nonexistent_tbl' in scope SELECT * FROM nonexistent_tbl",
    );
    expect(e.stackTrace).toBe("");
    expect(e.cause).toBeUndefined();
  });

  it("parses an authentication failure (no version suffix)", () => {
    const f = fixture("error-auth");
    const e = parseHttpError(f.status, f.headers, new TextDecoder().decode(f.body));
    expect(e.code).toBe(516);
    expect(e.message).toBe(
      "nobody: Authentication failed: password is incorrect, or there is no user with such name",
    );
    expect(e.message).not.toContain("not-a-real-secret");
  });

  it("keeps a multi-line message and only strips the final code name and version", () => {
    const e = parseHttpError(
      500,
      new Headers({ "X-ClickHouse-Exception-Code": "395" }),
      "Code: 395. DB::Exception: multi\nline. (X) (version 1)\n: tail. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.8.47.5 (official build))\n",
    );
    expect(e.message).toBe("multi\nline. (X) (version 1)\n: tail");
  });

  it("falls back to the header code, then to UNKNOWN_EXCEPTION, for a body that is not a ClickHouse error", () => {
    const e = parseHttpError(
      502,
      new Headers({ "X-ClickHouse-Exception-Code": "210" }),
      "<html>bad gateway</html>\n",
    );
    expect(e.code).toBe(210);
    expect(e.message).toBe("HTTP 502: <html>bad gateway</html>");
    const long = parseHttpError(502, new Headers(), "x".repeat(10_000));
    expect(long.message).toBe(`HTTP 502: ${"x".repeat(4096)}…`);
    const u = parseHttpError(503, new Headers(), "");
    expect(u.code).toBe(1002);
    expect(u.codeName).toBe("UNKNOWN_EXCEPTION");
    expect(u.message).toBe("HTTP 503");
  });
});

describe("errorBodyText", () => {
  it("returns an uncompressed body as text", () => {
    const f = fixture("error-unknown-table");
    expect(errorBodyText(f.body, false)).toMatch(/^Code: 60\. DB::Exception: Unknown table/);
  });

  it("decompresses a framed error body (compress=1)", () => {
    const f = fixture("error-unknown-table-compress");
    const e = parseHttpError(f.status, f.headers, errorBodyText(f.body, true));
    expect(e.code).toBe(60);
    expect(e.message).toBe(
      "Unknown table expression identifier 'nonexistent_tbl' in scope SELECT * FROM nonexistent_tbl",
    );
  });

  it("reads an unframed error body even with compress=1 (errors before the query runs)", () => {
    const f = fixture("error-unknown-database-compress");
    const e = parseHttpError(f.status, f.headers, errorBodyText(f.body, true));
    expect(e.code).toBe(81);
    expect(e.message).toBe("Database nodb does not exist");
  });

  it("takes the last frame of a 500 whose compressed body holds data blocks before the message", () => {
    // compress=1 buffers the start of the result, so an early exception still gets status 500,
    // but the body carries the buffered Native frames first and the message in the last frame.
    const f = fixture("midstream-compress-buffered");
    expect(f.status).toBe(500);
    const e = parseHttpError(f.status, f.headers, errorBodyText(f.body, true));
    expect(e.code).toBe(395);
    expect(e.message).toBe(THROW_IF(50000, "UInt16"));
  });
});

describe("splitStreamException", () => {
  it("splits the exception trailer off an uncompressed Native body, at any chunking", async () => {
    const f = fixture("midstream-plain");
    for (const size of SIZES) {
      const { data, error } = await collect(f.headers, chunked(f.body, size), false);
      expect(nativeRows(data)).toEqual(Array(50).fill(1000));
      expect(data).toEqual(f.body.subarray(0, data.length));
      expect(error?.code).toBe(395);
      expect(error?.message).toBe(THROW_IF(50000, "UInt16"));
    }
  });

  it("finds the trailer inside the compressed frames and yields decompressed data", async () => {
    const f = fixture("midstream-compress");
    expect(f.status).toBe(200);
    for (const size of SIZES) {
      const { data, error } = await collect(f.headers, chunked(f.body, size), true);
      // Frames 0-1 and the last 3 data frames of the trimmed capture, 1000 rows each.
      expect(nativeRows(data)).toEqual(Array(5).fill(1000));
      expect(error?.code).toBe(395);
      expect(error?.message).toBe(
        "Value passed to 'throwIf' function is non-zero: while executing 'FUNCTION throwIf(equals(__table1.number, 500000_UInt32) :: 3) -> throwIf(equals(__table1.number, 500000_UInt32)) UInt8 : 0'",
      );
    }
  });

  it("ignores marker bytes inside the data that do not carry the response's tag", async () => {
    const f = fixture("midstream-fake-marker");
    for (const size of [1, 13, 4096]) {
      const { data, error } = await collect(f.headers, chunked(f.body, size), false);
      expect(nativeRows(data)).toEqual(Array(5).fill(1000));
      expect(error?.code).toBe(395);
    }
    const ok = fixture("ok-fake-marker");
    const { data, error } = await collect(ok.headers, chunked(ok.body, 5), false);
    expect(data).toEqual(ok.body);
    expect(error).toBeUndefined();
  });

  it("passes the body through when there is no exception tag header", async () => {
    const f = fixture("midstream-plain");
    const { data, error } = await collect(new Headers(), chunked(f.body, 4096), false);
    expect(data).toEqual(f.body);
    expect(error).toBeUndefined();
  });

  it("stops reading at the end of the trailer, before the server's abrupt close", async () => {
    const f = fixture("midstream-plain");
    let closed = false;
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        yield f.body;
        throw new TypeError("terminated");
      } finally {
        closed = true;
      }
    }
    const { error } = await collect(f.headers, source(), false);
    expect(error?.code).toBe(395);
    expect(closed).toBe(true);
  });

  it("parses a trailer cut short by the end or failure of the source", async () => {
    const f = fixture("midstream-plain");
    const tag = f.headers.get("X-ClickHouse-Exception-Tag") as string;
    const cut = f.body.subarray(0, f.body.length - 30);
    const ended = await collect(f.headers, chunked(cut, 4096), false);
    expect(ended.error?.code).toBe(395);
    async function* failing(): AsyncGenerator<Uint8Array> {
      yield cut;
      throw new TypeError("terminated");
    }
    const failed = await collect(f.headers, failing(), false);
    expect(failed.error?.code).toBe(395);
    expect(failed.error?.message).not.toContain(tag);
  });

  it("strips the byte length of a non-ASCII message (the TCP message exactly)", async () => {
    const f = fixture("midstream-nonascii");
    for (const size of [1, 5, 4096]) {
      const { data, error } = await collect(f.headers, chunked(f.body, size), false);
      expect(nativeRows(data)).toEqual(Array(5).fill(1000));
      expect(error?.code).toBe(395);
      expect(error?.message).toBe(f.tcpMessage);
    }
  });

  it("parses a trailer cut at any point after the message's newline", async () => {
    const message =
      "Code: 395. DB::Exception: first ü\n12 apples. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.8.47.5 (official build))\n";
    const full = trailerFor(message);
    const msgEnd =
      full.length - enc.encode(`${enc.encode(message).length} ${TAG}\r\n__exception__\r\n`).length;
    for (let cut = msgEnd; cut <= full.length; cut++) {
      const { error } = await collect(tagged, chunked(full.subarray(0, cut), 3), false);
      expect({ cut, message: error?.message }).toEqual({ cut, message: "first ü\n12 apples" });
    }
    // Cut inside the message: a line starting with digits is kept, not taken for the length.
    const inside = Buffer.from(full).indexOf("12 apples") + "12 apples".length;
    const { error } = await collect(tagged, chunked(full.subarray(0, inside), 3), false);
    expect(error?.message.startsWith("first ü\n12 apple")).toBe(true);
  });

  it("splits a trailer after a block cut mid-way, at every chunk boundary", async () => {
    const f = fixture("midstream-plain");
    const r = new ByteReader(f.body);
    decodeBlock(r);
    const data = f.body.subarray(0, r.offset + 517); // one block and part of the next
    const body = concat([data, trailerFor("Code: 395. DB::Exception: boom. (X) (version 1)\n")]);
    for (let at = 0; at <= body.length; at++) {
      async function* two(): AsyncGenerator<Uint8Array> {
        yield body.slice(0, at);
        yield body.slice(at);
      }
      const got = await collect(tagged, two(), false);
      expect(got.data).toEqual(data);
      expect(got.error?.message).toBe("boom");
    }
  });

  it("rethrows a source failure that comes before any trailer", async () => {
    const f = fixture("midstream-plain");
    const boom = new TypeError("terminated");
    async function* failing(): AsyncGenerator<Uint8Array> {
      yield f.body.subarray(0, 1000);
      throw boom;
    }
    await expect(collect(f.headers, failing(), false)).rejects.toBe(boom);
  });

  it("throws DecodeError for a compressed body cut inside a frame", async () => {
    const frame = encodeFrame(new Uint8Array(100), "lz4");
    await expect(
      collect(new Headers(), chunked(frame.subarray(0, frame.length - 1), 10), true),
    ).rejects.toBeInstanceOf(DecodeError);
  });
});
