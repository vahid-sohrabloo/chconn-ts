import { describe, expect, it } from "vitest";
import { parseConnectionUrl, resolveOptions } from "../../src/client/config.js";
import {
  buildRequest,
  checkHttpHeaders,
  checkHttpSettings,
  checkRawSettings,
  type HttpTarget,
} from "../../src/client/http-request.js";
import { formatParamHttp } from "../../src/protocol/params.js";
import { VERSION } from "../../src/version.js";

const target: HttpTarget = {
  secure: false,
  host: "127.0.0.1",
  port: 8123,
  database: "db1",
  user: "alice",
  password: "s3cr3t-pw",
  quotaKey: "",
};

const DEFAULTS = "cancel_http_readonly_queries_on_client_close=1&send_progress_in_http_headers=0";

describe("buildRequest", () => {
  it("sends the query as the POST body when there is no data body", () => {
    const r = buildRequest(target, { sql: "SELECT 1", compression: false });
    expect(r.method).toBe("POST");
    expect(r.url).toBe(`http://127.0.0.1:8123/?database=db1&${DEFAULTS}`);
    expect(r.body).toBe("SELECT 1");
    expect(r.headers.get("X-ClickHouse-User")).toBe("alice");
    expect(r.headers.get("X-ClickHouse-Key")).toBe("s3cr3t-pw");
    expect(r.headers.has("X-ClickHouse-Quota")).toBe(false);
  });

  it("puts the query in the URL when there is a data body, and never the credentials", () => {
    for (const body of ["native", "json"] as const) {
      const r = buildRequest(target, {
        sql: "INSERT INTO t FORMAT Native",
        compression: false,
        body,
      });
      expect(r.url).toBe(
        `http://127.0.0.1:8123/?database=db1&${DEFAULTS}&query=INSERT+INTO+t+FORMAT+Native`,
      );
      expect(r.body).toBeUndefined();
      expect(r.url).not.toContain("s3cr3t");
      expect(r.url).not.toContain("alice");
    }
  });

  it("asks for compressed responses, and compressed request bodies only when there is one", () => {
    expect(buildRequest(target, { sql: "SELECT 1", compression: true }).url).toBe(
      `http://127.0.0.1:8123/?database=db1&${DEFAULTS}&compress=1`,
    );
    expect(
      buildRequest(target, {
        sql: "INSERT INTO t FORMAT Native",
        compression: true,
        body: "native",
      }).url,
    ).toBe(
      `http://127.0.0.1:8123/?database=db1&${DEFAULTS}&compress=1&decompress=1&query=INSERT+INTO+t+FORMAT+Native`,
    );
  });

  it("adds query_id, settings (booleans as 1/0) and param_ values", () => {
    const r = buildRequest(target, {
      sql: "SELECT {a:UInt64}, {s:String}",
      compression: false,
      queryId: "q-1",
      settings: { max_threads: 2, use_uncompressed_cache: true, readonly: false, x: 5n },
      params: { a: 18446744073709551615n, s: "a b&c=d+e%\n" },
    });
    expect(r.url).toBe(
      `http://127.0.0.1:8123/?database=db1&${DEFAULTS}&query_id=q-1` +
        "&max_threads=2&use_uncompressed_cache=1&readonly=0&x=5" +
        "&param_a=18446744073709551615&param_s=a+b%26c%3Dd%2Be%25%5Cn",
    );
    expect(new URL(r.url).searchParams.get("param_s")).toBe("a b&c=d+e%\\n");
  });

  it("lets the caller's settings override the defaults", () => {
    const r = buildRequest(target, {
      sql: "SELECT 1",
      compression: false,
      settings: { send_progress_in_http_headers: 1 },
    });
    expect(new URL(r.url).searchParams.getAll("send_progress_in_http_headers")).toEqual(["1"]);
  });

  it("sends raw settings verbatim after the settings, over the defaults", () => {
    const r = buildRequest(target, {
      sql: "SELECT 1",
      compression: false,
      settings: { max_threads: 2 },
      rawSettings: { max_threads: "3", session_timeout: "60", send_progress_in_http_headers: "1" },
    });
    const q = new URL(r.url).searchParams;
    expect(q.getAll("max_threads")).toEqual(["3"]);
    expect(q.getAll("session_timeout")).toEqual(["60"]);
    expect(q.getAll("send_progress_in_http_headers")).toEqual(["1"]);
  });

  it("refuses raw settings the request sets itself", () => {
    for (const name of [
      "query",
      "query_id",
      "database",
      "default_format",
      "compress",
      "decompress",
      "user",
      "password",
      "session_id",
      "role",
      "param_x",
    ]) {
      expect(() => checkRawSettings({ [name]: "1" })).toThrow(RangeError);
    }
    expect(() =>
      checkRawSettings({ session_timeout: "1", quota_key: "k", max_threads: "1" }),
    ).not.toThrow();
  });

  it("leaves out an empty database", () => {
    expect(
      buildRequest({ ...target, database: "" }, { sql: "SELECT 1", compression: false }).url,
    ).toBe(`http://127.0.0.1:8123/?${DEFAULTS}`);
  });

  it("uses https, brackets an IPv6 host, and sends the quota key and an empty password as headers", () => {
    const r = buildRequest(
      { ...target, secure: true, host: "::1", port: 8443, password: "", quotaKey: "qk" },
      { sql: "SELECT 1", compression: false },
    );
    expect(r.url).toBe(`https://[::1]:8443/?database=db1&${DEFAULTS}`);
    expect(r.headers.get("X-ClickHouse-Key")).toBe("");
    expect(r.headers.get("X-ClickHouse-Quota")).toBe("qk");
  });

  it("sends Latin-1 credentials in the X-ClickHouse headers", () => {
    const r = buildRequest(
      { ...target, user: "ålice", password: "péw" },
      { sql: "SELECT 1", compression: false },
    );
    expect(r.headers.get("X-ClickHouse-User")).toBe("ålice");
    expect(r.headers.get("X-ClickHouse-Key")).toBe("péw");
    expect(r.headers.has("Authorization")).toBe(false);
  });

  it("sends credentials a header value cannot carry as Basic auth (UTF-8)", () => {
    const basic = (user: string, password: string) => {
      const bytes = new TextEncoder().encode(`${user}:${password}`);
      return `Basic ${btoa(String.fromCharCode(...bytes))}`;
    };
    // Beyond Latin-1, or with surrounding whitespace (which Headers would trim).
    for (const [user, password] of [
      ["alice", "pфw"],
      ["юзер", "pw"],
      ["alice", " pw "],
      ["alice ", "pw"],
    ] as const) {
      const r = buildRequest(
        { ...target, user, password },
        { sql: "SELECT 1", compression: false },
      );
      expect(r.headers.get("Authorization")).toBe(basic(user, password));
      expect(r.headers.has("X-ClickHouse-User")).toBe(false);
      expect(r.headers.has("X-ClickHouse-Key")).toBe(false);
      expect(r.url).not.toContain(encodeURIComponent(password));
    }
  });
});

describe("buildRequest: pathname, session, roles, headers", () => {
  it("sends to the pathname, with session_id, repeated role and the custom headers", () => {
    const r = buildRequest(
      {
        ...target,
        pathname: "/proxy/ch",
        sessionId: "s 1",
        roles: ["r1", "r2"],
        headers: { "X-Trace": "t1", "x-other": "o" },
      },
      { sql: "SELECT 1", compression: false, settings: { session_id: "ignored" } },
    );
    const u = new URL(r.url);
    expect(u.pathname).toBe("/proxy/ch");
    expect(u.searchParams.getAll("session_id")).toEqual(["s 1"]);
    expect(u.searchParams.getAll("role")).toEqual(["r1", "r2"]);
    expect(r.headers.get("X-Trace")).toBe("t1");
    expect(r.headers.get("X-Other")).toBe("o");
    expect(r.headers.get("X-ClickHouse-User")).toBe("alice");
  });

  it("sends pre-formatted param_ values as they are, and decompress=1 only when asked", () => {
    const r = buildRequest(target, {
      sql: "INSERT INTO t FORMAT CSV",
      compression: false,
      compressRequest: true,
      body: "raw",
      formattedParams: { s: "a\\tb" },
    });
    const q = new URL(r.url).searchParams;
    expect(q.get("param_s")).toBe("a\\tb");
    expect(q.get("decompress")).toBe("1");
    expect(q.has("compress")).toBe(false);
    expect(q.get("query")).toBe("INSERT INTO t FORMAT CSV");
    const plain = buildRequest(target, {
      sql: "INSERT INTO t FORMAT CSV",
      compression: true,
      compressRequest: false,
      body: "raw",
    });
    const pq = new URL(plain.url).searchParams;
    expect(pq.get("compress")).toBe("1");
    expect(pq.has("decompress")).toBe(false);
  });
});

describe("checkHttpSettings", () => {
  it("refuses the names the HTTP interface reads as its own, including quota_key, session_timeout, session_check and role", () => {
    for (const name of [
      "user",
      "query",
      "default_format",
      "param_x",
      "quota_key",
      "session_timeout",
      "session_check",
      "role",
    ]) {
      expect(() => checkHttpSettings({ [name]: "1" }), name).toThrow(RangeError);
    }
    expect(() => checkHttpSettings({ session_id: "s", max_threads: 1 })).not.toThrow();
  });

  it("allows session_timeout and session_check in a session: the sessionId option or session_id", () => {
    const session = { session_timeout: 60, session_check: 1 };
    expect(() => checkHttpSettings(session, true)).not.toThrow();
    expect(() => checkHttpSettings({ ...session, session_id: "s" })).not.toThrow();
    expect(() => checkHttpSettings(session)).toThrow(RangeError);
    expect(() => checkHttpSettings({ quota_key: "k" }, true)).toThrow(RangeError);
  });
});

describe("checkHttpHeaders", () => {
  it("refuses headers the client sets itself, case-insensitively", () => {
    for (const name of [
      "X-ClickHouse-User",
      "x-clickhouse-format",
      "Authorization",
      "content-type",
      "Content-Encoding",
      "Connection",
      "user-agent",
      "Transfer-Encoding",
      "TE",
      "upgrade",
      "Keep-Alive",
      "expect",
      "Accept-Encoding",
    ]) {
      expect(() => checkHttpHeaders({ [name]: "v" }), name).toThrow(RangeError);
    }
    expect(() => checkHttpHeaders({ "X-Bad": "a\r\nb" })).toThrow(RangeError);
    expect(() => checkHttpHeaders({ "bad name": "v" })).toThrow(RangeError);
    expect(() => checkHttpHeaders({ "X-Trace": "t", Accept: "*/*", Host: "h" })).not.toThrow();
  });
});

describe("resolveOptions: HTTP options", () => {
  const http = { transport: "http" } as const;

  it("applies the defaults", () => {
    const r = resolveOptions(http);
    expect(r.pathname).toBe("/");
    expect(r.httpHeaders).toEqual({});
    expect(r.idleSocketTtlMs).toBe(25_000);
    expect(r.sessionId).toBeUndefined();
    expect(r.roles).toEqual([]);
  });

  it("normalizes the pathname and refuses one with a query or fragment", () => {
    expect(resolveOptions({ ...http, pathname: "proxy" }).pathname).toBe("/proxy");
    expect(resolveOptions({ ...http, pathname: "/a/b/" }).pathname).toBe("/a/b/");
    expect(() => resolveOptions({ ...http, pathname: "/a?x=1" })).toThrow(RangeError);
    expect(() => resolveOptions({ ...http, pathname: "/a#x" })).toThrow(RangeError);
  });

  it("refuses an idle socket TTL that is not 0 to 2^31-1 ms", () => {
    expect(resolveOptions({ ...http, idleSocketTtlMs: 0 }).idleSocketTtlMs).toBe(0);
    for (const v of [-1, 1.5, 2 ** 31, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(() => resolveOptions({ ...http, idleSocketTtlMs: v }), String(v)).toThrow(RangeError);
    }
  });

  it("refuses reserved custom headers", () => {
    expect(() => resolveOptions({ ...http, httpHeaders: { "X-ClickHouse-Key": "k" } })).toThrow(
      RangeError,
    );
  });

  it("sends User-Agent chconn-ts/<version>, after the application when given", () => {
    expect(
      buildRequest(target, { sql: "SELECT 1", compression: false }).headers.get("User-Agent"),
    ).toBe(`chconn-ts/${VERSION}`);
    const r = buildRequest(
      { ...target, application: "app/1" },
      { sql: "SELECT 1", compression: false },
    );
    expect(r.headers.get("User-Agent")).toBe(`app/1 chconn-ts/${VERSION}`);
    expect(resolveOptions({ ...http, application: "a" }).application).toBe("a");
    expect(() => resolveOptions({ ...http, application: "a\nb" })).toThrow(RangeError);
  });

  it("refuses an empty sessionId or role", () => {
    expect(() => resolveOptions({ ...http, sessionId: "" })).toThrow(RangeError);
    expect(() => resolveOptions({ ...http, roles: ["a", ""] })).toThrow(RangeError);
  });

  it("refuses roles and sessionId over TCP", () => {
    expect(() => resolveOptions({ roles: ["r"] })).toThrow(RangeError);
    expect(() => resolveOptions({ sessionId: "s" })).toThrow(RangeError);
    expect(resolveOptions({ ...http, roles: ["r"], sessionId: "s" })).toMatchObject({
      roles: ["r"],
      sessionId: "s",
    });
  });
});

describe("parseConnectionUrl: role", () => {
  it("maps one or more role keys to roles; over TCP they throw RangeError", () => {
    expect(parseConnectionUrl("http://h/?role=a").roles).toEqual(["a"]);
    expect(parseConnectionUrl("https://h/?role=a&role=b&max_threads=2")).toMatchObject({
      roles: ["a", "b"],
      settings: { max_threads: "2" },
    });
    expect(() => resolveOptions(parseConnectionUrl("clickhouse://h/?role=a"))).toThrow(RangeError);
  });
});

describe("VERSION", () => {
  it("is the package version", async () => {
    const { readFileSync } = await import("node:fs");
    expect(VERSION).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
  });
});

describe("formatParamHttp", () => {
  it("sends strings TSV-escaped and unquoted", () => {
    expect(formatParamHttp("O'Brien")).toBe("O'Brien");
    expect(formatParamHttp("a\\b")).toBe("a\\\\b");
    expect(formatParamHttp("a\nb\tc")).toBe("a\\nb\\tc");
    expect(formatParamHttp("\\N")).toBe("\\\\N");
    expect(formatParamHttp("\r\0\b\f")).toBe("\\r\\0\\b\\f");
  });

  it("sends null as \\N", () => {
    expect(formatParamHttp(null)).toBe("\\N");
  });

  it("sends numbers, bigints and booleans bare", () => {
    expect(formatParamHttp(123)).toBe("123");
    expect(formatParamHttp(1e21)).toBe("1000000000000000000000");
    expect(formatParamHttp(1e-7)).toBe("0.0000001");
    expect(formatParamHttp(-(2n ** 63n))).toBe("-9223372036854775808");
    expect(formatParamHttp(true)).toBe("true");
    expect(formatParamHttp(false)).toBe("false");
    expect(() => formatParamHttp(Number.NaN)).toThrow(RangeError);
  });

  it("sends a Date as its epoch, refusing the second before 1970 at top level", () => {
    expect(formatParamHttp(new Date(1704067200123))).toBe("1704067200.123");
    expect(formatParamHttp(new Date(0))).toBe("0000000000");
    expect(formatParamHttp(new Date(-1750))).toBe("-0000000001.750");
    expect(() => formatParamHttp(new Date(-250))).toThrow(RangeError);
    expect(formatParamHttp([new Date(-250)])).toBe("[-0000000000.250]");
    expect(formatParamHttp([new Date(5000), new Date(-1750)])).toBe(
      "['0000000005','-0000000001.750']",
    );
  });

  it("sends arrays as ClickHouse literals", () => {
    expect(formatParamHttp([1, 2])).toBe("[1,2]");
    expect(formatParamHttp([])).toBe("[]");
    expect(formatParamHttp([[1, 2], [3]])).toBe("[[1,2],[3]]");
    expect(formatParamHttp(["a'b", "c\\d", null])).toBe("['a\\'b','c\\\\d',NULL]");
  });
});
