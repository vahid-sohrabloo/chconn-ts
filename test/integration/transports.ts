import { inject } from "vitest";
import type { Column } from "../../src/columns/column.js";
import { createColumn } from "../../src/columns/factory.js";

/** The transports the parity suites run on. */
export const TRANSPORTS = ["tcp", "http"] as const;
export type TransportName = (typeof TRANSPORTS)[number];

/** The server URL for `transport` (may hold a password: never print it). */
export const urlOf = (transport: TransportName): string =>
  inject(transport === "tcp" ? "chUrl" : "chHttpUrl");

/**
 * TCP appends untyped values (typed by the insert header), HTTP needs `into` columns,
 * named by the statement's column list. The insertStream options for each.
 */
export const appendColumns = (
  transport: TransportName,
  ...types: string[]
): { into?: Column<unknown>[] } =>
  transport === "tcp" ? {} : { into: types.map((t) => createColumn(t)) };
