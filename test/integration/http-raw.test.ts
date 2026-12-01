import { afterEach, describe, expect, inject, it } from "vitest";
import { parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import type { HttpConnection } from "../../src/client/http-connection.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { expectMidBodyError } from "./version-rules.js";

const url = inject("chHttpUrl");
const conns: HttpConnection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function open(compression: "lz4" | "zstd" | "none" = "none"): Promise<HttpConnection> {
  const conn = (await connect({ ...parseConnectionUrl(url), compression })) as HttpConnection;
  conns.push(conn);
  return conn;
}

async function bytes(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of chunks) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

async function* body(text: string): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode(text);
}

/** The same statement sent with fetch, without our client: the server's own bytes. */
async function direct(sql: string, defaultFormat?: string): Promise<Buffer> {
  const u = new URL(url);
  const q = new URLSearchParams();
  if (defaultFormat !== undefined) q.set("default_format", defaultFormat);
  const res = await fetch(`${u.protocol}//${u.host}/?${q}`, {
    method: "POST",
    body: sql,
    headers: {
      "X-ClickHouse-User": decodeURIComponent(u.username) || "default",
      "X-ClickHouse-Key": decodeURIComponent(u.password),
    },
  });
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

const SQL =
  "SELECT number, toString(number) AS s, toUInt64(number) * 1000000000000 AS big, " +
  "[number, number + 1] AS arr, 'q\"\\\\t' AS esc FROM numbers(5)";

describe("HttpConnection.raw (ClickHouse 26.8)", () => {
  for (const compression of ["none", "lz4", "zstd"] as const) {
    it(`FORMAT CSV in the SQL returns the server's exact bytes (compression ${compression})`, async () => {
      const conn = await open(compression);
      const r = await conn.raw({ sql: `${SQL} FORMAT CSV` });
      expect(r.status).toBe(200);
      expect(r.headers["x-clickhouse-format"]).toBe("CSV");
      expect(r.headers["x-clickhouse-query-id"]).toMatch(/^[0-9a-f-]{36}$/);
      const got = await bytes(r.chunks);
      expect(got.toString()).toContain('0,"0",0,"[0,1]"');
      expect(got).toEqual(await direct(`${SQL} FORMAT CSV`));
      expect(conn.state).toBe("idle");
    });

    it(`defaultFormat JSONEachRow returns the server's exact bytes (compression ${compression})`, async () => {
      const conn = await open(compression);
      const r = await conn.raw({ sql: SQL, defaultFormat: "JSONEachRow", queryId: "raw-json-1" });
      expect(r.headers["x-clickhouse-format"]).toBe("JSONEachRow");
      expect(r.headers["x-clickhouse-query-id"]).toBe("raw-json-1");
      expect(JSON.parse(r.headers["x-clickhouse-summary"] as string).read_rows).toBe("5");
      expect(await bytes(r.chunks)).toEqual(await direct(SQL, "JSONEachRow"));
    });
  }

  it("a mid-stream server error is thrown after the data that came before it", async () => {
    const conn = await open();
    const r = await conn.raw({
      sql: "SELECT throwIf(number = 50000) FROM numbers(100000) SETTINGS max_block_size=1000, max_threads=1 FORMAT TSV",
    });
    expect(r.status).toBe(200);
    const parts: Buffer[] = [];
    let err: unknown;
    try {
      for await (const c of r.chunks) parts.push(Buffer.from(c));
    } catch (e) {
      err = e;
    }
    const text = Buffer.concat(parts).toString();
    if (expectMidBodyError(err)) expect(text).not.toContain("__exception__");
    // Version rule TAGGED_HTTP_EXCEPTION: 25.8 writes the exception into the body, untagged.
    else expect(text).toContain("__exception__\r\nCode: 395.");
    expect(text.startsWith("0\n0\n")).toBe(true);
    expect(conn.state).toBe("idle");
  });

  it("ignoreErrorResponse returns the server's error body", async () => {
    const conn = await open();
    const r = await conn.raw({ sql: "SELECT * FROM no_such_table_raw", ignoreErrorResponse: true });
    expect(r.status).toBe(404);
    expect(r.headers["x-clickhouse-exception-code"]).toBe("60");
    expect((await bytes(r.chunks)).toString()).toMatch(
      /^Code: 60\. DB::Exception: .*UNKNOWN_TABLE/,
    );
  });

  it("session_id keeps a temporary table across raw() calls", async () => {
    const conn = await open();
    const sessionId = `raw-session-${Date.now()}`;
    await bytes((await conn.raw({ sql: "CREATE TEMPORARY TABLE t (n UInt8)", sessionId })).chunks);
    await bytes(
      (await conn.raw({ sql: "INSERT INTO t FORMAT CSV", body: body("1\n2\n"), sessionId })).chunks,
    );
    const r = await conn.raw({ sql: "SELECT sum(n) FROM t FORMAT CSV", sessionId });
    expect((await bytes(r.chunks)).toString()).toBe("3\n");
    // Outside the session the table does not exist.
    const err = await conn.raw({ sql: "SELECT sum(n) FROM t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClickHouseError);
    expect((err as ClickHouseError).code).toBe(60);
  });

  it("sends a compressed body", async () => {
    const conn = await open();
    const sessionId = `raw-session-lz4-${Date.now()}`;
    await bytes((await conn.raw({ sql: "CREATE TEMPORARY TABLE t (s String)", sessionId })).chunks);
    await bytes(
      (
        await conn.raw({
          sql: "INSERT INTO t FORMAT TSV",
          body: body("a\nb\n"),
          compressRequest: true,
          sessionId,
        })
      ).chunks,
    );
    const r = await conn.raw({
      sql: "SELECT groupArray(s) FROM t FORMAT JSONCompactEachRow",
      sessionId,
      compressResponse: true,
    });
    expect((await bytes(r.chunks)).toString()).toBe('[["a","b"]]\n');
  });
});
