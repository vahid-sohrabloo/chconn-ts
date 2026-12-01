import { parseError as officialParseError } from "@clickhouse/client";
import { describe, expect, it } from "vitest";
import { parseHttpError } from "../../src/client/http-errors.js";
import { fromChconnError } from "../../src/compat/error.js";
import { ClickHouseError, parseError } from "../../src/compat/index.js";
import { ClickHouseError as ChconnClickHouseError } from "../../src/errors/clickhouse-error.js";
import { ConnectionError, MaxPendingBytesError } from "../../src/errors.js";

const V = "(version 26.8.47.5 (official build))";
const UNKNOWN_TABLE = `Code: 60. DB::Exception: Unknown table expression identifier 'nope_table' in scope SELECT * FROM nope_table. (UNKNOWN_TABLE) ${V}`;
const THROW_IF = `Code: 395. DB::Exception: mid "q": while executing 'FUNCTION throwIf(equals(__table1.number, 3_UInt8) :: 0, 'mid "q"'_String :: 2) -> throwIf(equals(__table1.number, 3_UInt8), 'mid "q"'_String) UInt8 : 3'. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) ${V}`;
const SYNTAX = `Code: 62. DB::Exception: Syntax error: failed at position 1 (SELEC): SELEC 1. Expected one of: Query, SELECT. (SYNTAX_ERROR) ${V}`;
const CLUSTER = `Code: 57. DB::Exception: There was an error on [host:9000]: Code: 57. DB::Exception: Table default.t already exists. (TABLE_ALREADY_EXISTS) ${V}. (TABLE_ALREADY_EXISTS) ${V}`;

/** Text, and the official client's parse of it (captured from 26.8 and the client's own notes). */
const corpus: [string, string, { message: string; code: string; type: string } | undefined][] = [
  [
    "plain",
    `${UNKNOWN_TABLE}\n`,
    {
      message:
        "Unknown table expression identifier 'nope_table' in scope SELECT * FROM nope_table. ",
      code: "60",
      type: "UNKNOWN_TABLE",
    },
  ],
  [
    "quotes and parentheses in the message",
    THROW_IF,
    {
      message: `mid "q": while executing 'FUNCTION throwIf(equals(__table1.number, 3_UInt8) :: 0, 'mid "q"'_String :: 2) -> throwIf(equals(__table1.number, 3_UInt8), 'mid "q"'_String) UInt8 : 3'. `,
      code: "395",
      type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
    },
  ],
  // The official regex stops at the first `(TYPE)`-like group: the type is "SELEC".
  [
    "syntax error",
    SYNTAX,
    { message: "Syntax error: failed at position 1 ", code: "62", type: "SELEC" },
  ],
  [
    "cluster-wrapped",
    CLUSTER,
    { message: "Table default.t already exists. ", code: "57", type: "TABLE_ALREADY_EXISTS" },
  ],
  [
    'JSON {"exception"}',
    `{"a":1}\n${JSON.stringify({ exception: THROW_IF })}\n`,
    {
      message: `mid "q": while executing 'FUNCTION throwIf(equals(__table1.number, 3_UInt8) :: 0, 'mid "q"'_String :: 2) -> throwIf(equals(__table1.number, 3_UInt8), 'mid "q"'_String) UInt8 : 3'. `,
      code: "395",
      type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
    },
  ],
  [
    "JSON document with an exception key",
    JSON.stringify({ meta: [], data: [], exception: UNKNOWN_TABLE }, null, "\t"),
    {
      message:
        "Unknown table expression identifier 'nope_table' in scope SELECT * FROM nope_table. ",
      code: "60",
      type: "UNKNOWN_TABLE",
    },
  ],
  [
    'compact ["…"]',
    `["n"]\n["UInt64"]\n[1]\n${JSON.stringify([THROW_IF])}\n`,
    {
      message: `mid "q": while executing 'FUNCTION throwIf(equals(__table1.number, 3_UInt8) :: 0, 'mid "q"'_String :: 2) -> throwIf(equals(__table1.number, 3_UInt8), 'mid "q"'_String) UInt8 : 3'. `,
      code: "395",
      type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
    },
  ],
  [
    'WithProgress {"row":{"exception"}}',
    `{"progress":{"read_rows":"1"}}\n${JSON.stringify({ row: { exception: UNKNOWN_TABLE } })}\n`,
    {
      message:
        "Unknown table expression identifier 'nope_table' in scope SELECT * FROM nope_table. ",
      code: "60",
      type: "UNKNOWN_TABLE",
    },
  ],
  [
    "a column named exception holding a non-error value",
    `${JSON.stringify({ exception: "fine" })}\n${UNKNOWN_TABLE}`,
    {
      message:
        "Unknown table expression identifier 'nope_table' in scope SELECT * FROM nope_table. ",
      code: "60",
      type: "UNKNOWN_TABLE",
    },
  ],
  ["non-matching text", "<html>502 Bad Gateway</html>", undefined],
  ["lower-case type", "Code: 1. DB::Exception: x (bad)", undefined],
];

describe("parseError", () => {
  for (const [name, text, want] of corpus) {
    it(name, () => {
      const got = parseError(text);
      const official = officialParseError(text);
      if (want === undefined) {
        expect(got).not.toBeInstanceOf(ClickHouseError);
        expect(got).toBeInstanceOf(Error);
        expect(got.message).toBe(text);
      } else {
        expect(got).toBeInstanceOf(ClickHouseError);
        expect({
          message: got.message,
          code: (got as ClickHouseError).code,
          type: (got as ClickHouseError).type,
        }).toEqual(want);
      }
      expect({ ...got, message: got.message, name: got.name }).toEqual({
        ...official,
        message: official.message,
        name: official.name,
      });
    });
  }

  it("returns the given Error itself when it does not match", () => {
    const e = new Error("socket hang up");
    expect(parseError(e)).toBe(e);
    const parsed = parseError(new Error(UNKNOWN_TABLE));
    expect(parsed).toBeInstanceOf(ClickHouseError);
    expect((parsed as ClickHouseError).code).toBe("60");
  });
});

describe("ClickHouseError", () => {
  it("has the official shape: string code, type, Error name", () => {
    const e = new ClickHouseError({ message: "m", code: "60", type: "UNKNOWN_TABLE" });
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(ClickHouseError);
    expect(e.message).toBe("m");
    expect(e.code).toBe("60");
    expect(e.type).toBe("UNKNOWN_TABLE");
    expect(e.name).toBe("Error");
  });
});

describe("fromChconnError", () => {
  it("parses the server text an HTTP error came from, exactly as the official client", () => {
    for (const body of [UNKNOWN_TABLE, THROW_IF, SYNTAX, CLUSTER]) {
      const e = fromChconnError(parseHttpError(500, new Headers(), body)) as Error;
      const official = officialParseError(body) as ClickHouseError;
      expect(e).toBeInstanceOf(ClickHouseError);
      expect({
        message: e.message,
        code: (e as ClickHouseError).code,
        type: (e as ClickHouseError).type,
      }).toEqual({
        message: official.message,
        code: official.code,
        type: official.type,
      });
    }
  });

  it("a non-ClickHouse HTTP body becomes a plain Error with the official text", () => {
    const e = fromChconnError(parseHttpError(502, new Headers(), "<html>bad gateway</html>"));
    expect(e).not.toBeInstanceOf(ClickHouseError);
    expect((e as Error).message).toBe("<html>bad gateway</html>");
  });

  it("forms a TCP error's message as the official client forms the same HTTP text", () => {
    // The fields TCP gives for the errors above (probed on 26.8).
    const tcp = (code: number, message: string) =>
      new ChconnClickHouseError({ code, serverName: "DB::Exception", message, stackTrace: "" });
    const cases: [ChconnClickHouseError, string][] = [
      [
        tcp(
          60,
          "Unknown table expression identifier 'nope_table' in scope SELECT * FROM nope_table",
        ),
        UNKNOWN_TABLE,
      ],
      [
        tcp(
          62,
          "Syntax error: failed at position 1 (SELEC): SELEC 1. Expected one of: Query, SELECT",
        ),
        SYNTAX,
      ],
    ];
    for (const [err, httpText] of cases) {
      const e = fromChconnError(err) as ClickHouseError;
      const official = officialParseError(httpText) as ClickHouseError;
      expect({ message: e.message, code: e.code, type: e.type }).toEqual({
        message: official.message,
        code: official.code,
        type: official.type,
      });
    }
  });

  it("passes other errors through", () => {
    const e = new RangeError("x");
    expect(fromChconnError(e)).toBe(e);
    const reset = new ConnectionError("closed by the server", "ECONNRESET");
    expect(fromChconnError(reset)).toBe(reset);
    const tooBig = new MaxPendingBytesError("block exceeds maxPendingBytes (1048576)");
    expect(fromChconnError(tooBig)).toBe(tooBig);
  });

  it("a timeout (ConnectionError ETIMEDOUT): Error('Timeout error.')", () => {
    const e = fromChconnError(new ConnectionError("no data for 500ms", "ETIMEDOUT")) as Error;
    expect(e.constructor).toBe(Error);
    expect(e.message).toBe("Timeout error.");
  });

  it("a ConnectionError caused by a Node socket error: that Node error", () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
      code: "ECONNREFUSED",
    });
    expect(fromChconnError(new ConnectionError("x", "ECONNREFUSED", { cause }))).toBe(cause);
  });

  it("unwraps nested ConnectionErrors: a timeout inside, or the innermost Node error", () => {
    const timeout = new ConnectionError("outer", "ECONNRESET", {
      cause: new ConnectionError("no data for 500ms", "ETIMEDOUT"),
    });
    expect((fromChconnError(timeout) as Error).message).toBe("Timeout error.");
    const node = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
      code: "ECONNREFUSED",
    });
    const nested = new ConnectionError("outer", "ECONNREFUSED", {
      cause: new ConnectionError("inner", "ECONNREFUSED", { cause: node }),
    });
    expect(fromChconnError(nested)).toBe(node);
    const bare = new ConnectionError("outer", "ECONNRESET", {
      cause: new ConnectionError("inner", "ECONNRESET"),
    });
    expect(fromChconnError(bare)).toBe(bare);
  });
});
