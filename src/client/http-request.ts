import { formatParamHttp, type ParamValue } from "../protocol/params.js";
import { type SettingValue, settingText } from "../protocol/settings.js";
import { VERSION } from "../version.js";

/** @internal Where, and as whom, HTTP statements are sent. */
export interface HttpTarget {
  secure: boolean;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** Sent as `X-ClickHouse-Quota` when not empty. */
  quotaKey: string;
  /** The URL path requests go to. Default `/`. */
  pathname?: string | undefined;
  /** Sent as `session_id`. */
  sessionId?: string | undefined;
  /** Each sent as a `role` parameter. */
  roles?: readonly string[] | undefined;
  /** Custom headers (checked by checkHttpHeaders); the client's own are set after them. */
  headers?: Readonly<Record<string, string>> | undefined;
  /** Put before `chconn-ts/<version>` in User-Agent when not empty. */
  application?: string | undefined;
}

/** @internal One HTTP statement. */
export interface HttpStatement {
  sql: string;
  params?: Readonly<Record<string, ParamValue>> | undefined;
  /** Every setting for the statement (connection settings merged by the caller). */
  settings?: Readonly<Record<string, SettingValue>> | undefined;
  /** Settings already in their text form, sent as they are, after `settings` (compat layer). */
  rawSettings?: Readonly<Record<string, string>> | undefined;
  /** Whether the request defaults (`DEFAULT_SETTINGS`) are sent. Default true. */
  coreDefaults?: boolean | undefined;
  /** `param_*` values already in the server's text form, sent as they are. */
  formattedParams?: Readonly<Record<string, string>> | undefined;
  queryId?: string | undefined;
  /** ClickHouse framing: `compress=1` for the response, and `decompress=1` for a data body. */
  compression: boolean;
  /** Whether a data body is framed (`decompress=1`). Default `compression`. */
  compressRequest?: boolean | undefined;
  /** A data body (INSERT) moves the query text into the URL. Default `none`. */
  body?: "native" | "json" | "raw" | "none" | undefined;
}

/** @internal */
export interface HttpRequestParts {
  url: string;
  method: "POST";
  headers: Headers;
  /** The query text, when it is the request body (no data body). */
  body?: string;
}

/** Settings sent on every request; the statement's settings override them. */
const DEFAULT_SETTINGS: Readonly<Record<string, SettingValue>> = {
  cancel_http_readonly_queries_on_client_close: 1,
  send_progress_in_http_headers: 0,
};

/**
 * @internal Whether no header value can carry `s`: a C0 control character or DEL (Node refuses
 * them; fetch's Headers refuses CR, LF and NUL).
 */
export function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * @internal Whether a header value would not carry `s` as is: a character beyond Latin-1 (a
 * TypeError in Headers), or surrounding whitespace (which Headers trims). Such credentials go in
 * `Authorization: Basic`, as UTF-8 (probed on 26.8).
 */
export const needsBasicAuth = (s: string): boolean => /[\u0100-\uffff]|^[ \t]|[ \t]$/.test(s);

/** URL parameters the HTTP interface reads as its own, not as settings. */
const HTTP_PARAMETERS = new Set([
  "user",
  "password",
  "query",
  "database",
  "query_id",
  "compress",
  "decompress",
  "default_format",
  "client_protocol_version",
  "quota_key",
  "session_timeout",
  "session_check",
  "role",
]);

/** HTTP session parameters, which a setting may carry in a session. */
const SESSION_PARAMETERS = new Set(["session_timeout", "session_check"]);

/**
 * @internal Throws RangeError for a setting the HTTP interface would read as one of its own
 * parameters (`param_*` included): the options (`user`, `queryId`, `params`, `roles`, …) set
 * those, and `quota_key` would conflict with `X-ClickHouse-Quota`. `session_id` is allowed: it
 * runs the requests in a server session (the `sessionId` option wins over it). In a session
 * (`inSession`, or a `session_id` setting), so are the session parameters `session_timeout` and
 * `session_check`, which the server reads only with a session.
 */
export function checkHttpSettings(
  settings: Readonly<Record<string, SettingValue>> | undefined,
  inSession = false,
): void {
  const session = inSession || settings?.session_id !== undefined;
  for (const name of Object.keys(settings ?? {})) {
    if (session && SESSION_PARAMETERS.has(name)) continue;
    if (HTTP_PARAMETERS.has(name) || name.startsWith("param_")) {
      throw new RangeError(
        `"${name}" is an HTTP interface parameter, not a setting: use the options`,
      );
    }
  }
}

/** @internal URL parameters the request builder sets itself: never sent as raw settings. */
export const OWN_PARAMETERS: ReadonlySet<string> = new Set([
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
]);

/**
 * @internal Throws RangeError for a raw setting (sent verbatim, unchecked otherwise) that is a URL
 * parameter the request builder sets itself, `param_*` included: `HttpConnection.raw` has an
 * option for each.
 */
export function checkRawSettings(settings: Readonly<Record<string, string>> | undefined): void {
  for (const name of Object.keys(settings ?? {})) {
    if (OWN_PARAMETERS.has(name) || name.startsWith("param_")) {
      throw new RangeError(`"${name}" cannot be a raw setting: use the raw() options`);
    }
  }
}

/**
 * Headers the client sets, or that would change the message framing or the encoding of the
 * response (our compression is ClickHouse's LZ4 framing, not HTTP content coding).
 */
const RESERVED_HEADERS = new Set([
  "authorization",
  "connection",
  "user-agent",
  "transfer-encoding",
  "te",
  "upgrade",
  "keep-alive",
  "expect",
  "accept-encoding",
]);

/**
 * @internal Throws RangeError for a custom header the client sets itself or that changes how the
 * message is framed or encoded (`X-ClickHouse-*`, `Content-*`, `Authorization`, `Connection`,
 * `User-Agent`, `Transfer-Encoding`, `TE`, `Upgrade`, `Keep-Alive`, `Expect`, `Accept-Encoding`,
 * in any case), or one no request can carry (an invalid name, a control character in the value).
 * Values are never in the message.
 */
export function checkHttpHeaders(headers: Readonly<Record<string, string>> | undefined): void {
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (
      lower.startsWith("x-clickhouse-") ||
      lower.startsWith("content-") ||
      RESERVED_HEADERS.has(lower)
    ) {
      throw new RangeError(`the "${name}" header cannot be set: the client sets or relies on it`);
    }
    let valid = typeof value === "string" && !hasControlChar(value);
    try {
      new Headers().set(name, valid ? value : "");
    } catch {
      valid = false;
    }
    if (!valid) throw new RangeError(`the "${name}" header cannot be sent`);
  }
}

/** @internal Throws RangeError for an empty session ID or role (the server would ignore it). */
export function checkSession(
  sessionId: string | undefined,
  roles: readonly string[] | undefined,
): void {
  if (sessionId === "") throw new RangeError("sessionId cannot be empty");
  if (roles?.some((r) => r === "")) throw new RangeError("a role cannot be empty");
}

/** @internal `[<application> ]chconn-ts/<version>`. */
export const userAgent = (application: string | undefined): string =>
  application === undefined || application === ""
    ? `chconn-ts/${VERSION}`
    : `${application} chconn-ts/${VERSION}`;

/**
 * @internal Builds a ClickHouse HTTP request. Credentials go only in the `X-ClickHouse-User` and
 * `X-ClickHouse-Key` headers, or in `Authorization: Basic` when those cannot carry them
 * (`needsBasicAuth`); never in the URL. resolveOptions has refused credentials neither carries.
 */
export function buildRequest(t: HttpTarget, s: HttpStatement): HttpRequestParts {
  const host = t.host.includes(":") ? `[${t.host}]` : t.host;
  const url = new URL(`${t.secure ? "https" : "http"}://${host}:${t.port}${t.pathname ?? "/"}`);
  const q = url.searchParams;
  if (t.database !== "") q.set("database", t.database);
  if (s.coreDefaults !== false) {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) q.set(k, settingText(v));
  }
  if (s.queryId !== undefined) q.set("query_id", s.queryId);
  for (const [k, v] of Object.entries(s.settings ?? {})) q.set(k, settingText(v));
  for (const [k, v] of Object.entries(s.rawSettings ?? {})) q.set(k, v);
  for (const [k, v] of Object.entries(s.params ?? {})) q.set(`param_${k}`, formatParamHttp(v));
  for (const [k, v] of Object.entries(s.formattedParams ?? {})) q.set(`param_${k}`, v);
  if (t.sessionId !== undefined) q.set("session_id", t.sessionId);
  for (const role of t.roles ?? []) q.append("role", role);
  const hasBody = s.body !== undefined && s.body !== "none";
  if (s.compression) q.set("compress", "1");
  // decompress=1 means the request body is framed, so only with a data body.
  if (hasBody && (s.compressRequest ?? s.compression)) q.set("decompress", "1");
  if (hasBody) q.set("query", s.sql);

  const headers = new Headers(t.headers);
  headers.set("User-Agent", userAgent(t.application));
  if (needsBasicAuth(t.user) || needsBasicAuth(t.password)) {
    const bytes = new TextEncoder().encode(`${t.user}:${t.password}`);
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    headers.set("Authorization", `Basic ${btoa(binary)}`);
  } else {
    headers.set("X-ClickHouse-User", t.user);
    headers.set("X-ClickHouse-Key", t.password);
  }
  if (t.quotaKey !== "") headers.set("X-ClickHouse-Quota", t.quotaKey);
  const parts: HttpRequestParts = { url: url.toString(), method: "POST", headers };
  if (!hasBody) parts.body = s.sql;
  return parts;
}
