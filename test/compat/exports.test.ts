import * as official from "@clickhouse/client";
import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  BaseResultSet,
  ClickHouseSettingsInterface,
  ClickHouseSummary,
  MergeTreeSettings,
  ResultSet,
  Row,
  StreamReadable,
  WithClickHouseSummary,
} from "../../src/compat/index.js";
import * as compat from "../../src/compat/index.js";

describe("official helpers exported by chconn/compat", () => {
  const rows: unknown[] = [
    null,
    undefined,
    1,
    "row",
    [],
    { row: { a: 1 } },
    { row: 1, extra: 2 },
    { progress: { read_rows: "1", read_bytes: "2", elapsed_ns: "3" } },
    { progress: {}, row: {} },
    { exception: "boom" },
    { exception: "boom", row: 1 },
    { meta: [] },
    { totals: {} },
    {},
  ];

  it("isProgressRow, isRow and isException classify rows as the official ones do", () => {
    for (const row of rows) {
      expect(compat.isProgressRow(row), JSON.stringify(row)).toBe(official.isProgressRow(row));
      expect(compat.isRow(row), JSON.stringify(row)).toBe(official.isRow(row));
      expect(compat.isException(row), JSON.stringify(row)).toBe(official.isException(row));
    }
  });

  it("narrow as the official type guards", () => {
    const row: unknown = { row: { a: 1 } };
    if (compat.isRow<{ a: number }>(row)) expectTypeOf(row.row).toEqualTypeOf<{ a: number }>();
    if (compat.isException(row)) expectTypeOf(row.exception).toEqualTypeOf<string>();
    if (compat.isProgressRow(row)) expectTypeOf(row.progress.read_rows).toEqualTypeOf<string>();
  });

  it("types: WithClickHouseSummary, BaseResultSet and the settings types", () => {
    expectTypeOf<WithClickHouseSummary>().toEqualTypeOf<{ summary?: ClickHouseSummary }>();
    // The compat ResultSet is a BaseResultSet, as the official one.
    expectTypeOf<ResultSet<"JSONEachRow">>().toExtend<
      BaseResultSet<StreamReadable<Row<unknown, "JSONEachRow">[]>, "JSONEachRow">
    >();
    // What the official types accept, the compat ones accept (names and value types unchecked).
    expectTypeOf<official.ClickHouseSettingsInterface>().toExtend<ClickHouseSettingsInterface>();
    // The official MergeTreeSettings is an interface, so not assignable to a record type; values
    // of its shapes (Bool 0 | 1, UInt64 string, Seconds and Float number) are.
    const merge = {
      allow_nullable_key: 1,
      index_granularity: "8192",
      lock_acquire_timeout_for_background_operations: 120,
    } satisfies official.MergeTreeSettings;
    expectTypeOf(merge).toExtend<MergeTreeSettings>();
  });
});
