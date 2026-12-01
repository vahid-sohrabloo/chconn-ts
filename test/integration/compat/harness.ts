import {
  createClient as createOfficial,
  type ClickHouseClient as OfficialClient,
  type ClickHouseClientConfigOptions as OfficialConfig,
  ClickHouseLogLevel as OfficialLogLevel,
} from "@clickhouse/client";
import { expect, inject } from "vitest";
import {
  type ClickHouseClient,
  type ClickHouseClientConfigOptions,
  ClickHouseLogLevel,
  createClient,
} from "../../../src/compat/index.js";

/** Values the server measures: never compared. */
export const MEASURED = ["statistics", "elapsed", "elapsed_ns", "query_id", "summary"] as const;

/** The official @clickhouse/client against the test server's HTTP interface, logging off. */
export function official(config: OfficialConfig = {}): OfficialClient {
  return createOfficial({
    url: inject("chHttpUrl"),
    log: { level: OfficialLogLevel.OFF },
    ...config,
  });
}

/** chconn/compat against the test server over `transport`, logging off. */
export function compat(
  transport: "http" | "tcp",
  config: ClickHouseClientConfigOptions = {},
): ClickHouseClient {
  return createClient({
    url: inject(transport === "http" ? "chHttpUrl" : "chUrl"),
    log: { level: ClickHouseLogLevel.OFF },
    ...config,
  });
}

/** `value` without the properties named in `ignore` (at any depth). */
function strip(value: unknown, ignore: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => strip(v, ignore));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !ignore.has(k))
      .map(([k, v]) => [k, strip(v, ignore)]),
  );
}

/**
 * Deep-compares two parsed results, key order included, leaving out the properties named in
 * `ignore` (default: the server-measured ones) at any depth.
 */
export function compareJson(
  actual: unknown,
  expected: unknown,
  opts: { ignore?: readonly string[] } = {},
): void {
  const ignore = new Set(opts.ignore ?? MEASURED);
  const a = strip(actual, ignore);
  const b = strip(expected, ignore);
  expect(a).toStrictEqual(b);
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
}

/**
 * JSON text without the whitespace outside its strings: version rule PRETTY_JSON_INLINE_ARRAYS
 * compares pretty `JSON` from 25.8, which lays arrays out differently, by its tokens.
 */
export const squashJson = (text: string): string => text.replace(/("(?:[^"\\]|\\.)*")|\s+/g, "$1");
