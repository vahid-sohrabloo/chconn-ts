import { serverTextOf } from "../client/http-errors.js";
import { ClickHouseError as ChconnClickHouseError } from "../errors/clickhouse-error.js";
import { ChconnError, ConnectionError } from "../errors.js";
import { serverMessageOf } from "../protocol/server-packets.js";

/**
 * The official client's regex: the greedy `.*Exception: ` anchors on the innermost exception of a
 * cluster-wrapped error; the lazy message stops at the first `(TYPE)`, a group of at least three
 * consecutive upper-case letters.
 */
const errorRe =
  /(Code|Error): (?<code>\d+).*Exception: (?<message>.+?)\((?<type>(?=[A-Z0-9_]*[A-Z]{3})[A-Z0-9_]+)\)/s;

/** An error that is thrown by the ClickHouse server, as in @clickhouse/client. */
export class ClickHouseError extends Error {
  /** The numeric error code, as a string (e.g. `'60'`). */
  readonly code: string;
  /** The error name (e.g. `'UNKNOWN_TABLE'`). */
  readonly type: string | undefined;

  constructor({ message, code, type }: { message: string; code: string; type?: string }) {
    super(message);
    this.code = code;
    this.type = type;
    Object.setPrototypeOf(this, ClickHouseError.prototype);
  }
}

/**
 * Parses a ClickHouse error text as @clickhouse/client does: a JSON-wrapped exception first
 * (`{"exception": "…"}`, `["…"]`, `{"row":{"exception":"…"}}`, whole body or one per line),
 * then the raw text. No match: the given Error, or an Error with the text.
 */
export function parseError(input: string | Error): ClickHouseError | Error {
  const text = input instanceof Error ? input.message : input;
  for (const candidate of [...jsonExceptionCandidates(text), text]) {
    const groups = errorRe.exec(candidate)?.groups;
    if (groups) {
      return new ClickHouseError({
        message: groups.message as string,
        code: groups.code as string,
        type: groups.type as string,
      });
    }
  }
  return input instanceof Error ? input : new Error(input);
}

function jsonExceptionCandidates(text: string): string[] {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
  const out: string[] = [];
  for (const candidate of [trimmed, ...trimmed.split("\n")]) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    const exception = exceptionOf(value);
    if (exception !== undefined) out.push(exception);
  }
  return out;
}

function exceptionOf(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.length === 1 && typeof value[0] === "string" ? value[0] : undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  const { exception, row } = value as { exception?: unknown; row?: unknown };
  if (typeof exception === "string") return exception;
  if (row !== null && typeof row === "object" && !Array.isArray(row)) {
    const nested = (row as { exception?: unknown }).exception;
    return typeof nested === "string" ? nested : undefined;
  }
  return undefined;
}

/**
 * @internal A chconn error as the official client would report it. A ClickHouseError: the server
 * text an HTTP error came from, parsed with `parseError`; a TCP error carries no such text, so
 * the text the HTTP interface sends for it (`Code: N. DB::Exception: <message>. (NAME)`, with the
 * message untrimmed, as the server sent it) is parsed instead. A timeout (ConnectionError `ETIMEDOUT`): `Error('Timeout error.')`. A ConnectionError
 * caused by a Node socket error (`ECONNREFUSED`, …), also through nested ConnectionErrors: that
 * Node error. Any other error is returned as it is.
 */
export function fromChconnError(e: unknown): unknown {
  if (e instanceof ConnectionError) {
    // Down a chain of ConnectionErrors to a timeout, or to the Node error that caused them.
    for (let c: unknown = e; c instanceof ConnectionError; c = c.cause) {
      if (c.code === "ETIMEDOUT") return new Error("Timeout error.");
      const cause = c.cause as { code?: unknown } | undefined;
      if (
        cause instanceof Error &&
        !(cause instanceof ChconnError) &&
        typeof cause.code === "string"
      ) {
        return cause;
      }
    }
    return e;
  }
  if (!(e instanceof ChconnClickHouseError)) return e;
  const text =
    serverTextOf(e) ??
    `Code: ${e.code}. ${e.serverName || "DB::Exception"}: ${serverMessageOf(e) ?? e.message}.${e.codeName === undefined ? "" : ` (${e.codeName})`}`;
  return parseError(text);
}

/** @internal The official client's message for a request whose `abort_signal` aborted. */
export const ABORTED = "The user aborted a request.";
