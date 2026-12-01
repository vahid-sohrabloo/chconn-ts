import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import type { Column } from "../../src/columns/column.js";
import { createColumn } from "../../src/columns/factory.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import { TRANSPORTS, urlOf } from "./transports.js";
import { BFLOAT16_NEGATIVE_ZERO_STORED } from "./version-rules.js";

// The added types, at their extremes. Time and Time64 are on by
// default on 26.8; enable_time_time64_type (25.6+) turns them on where they are not.
const SETTINGS = { enable_time_time64_type: 1 };

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/** [expression, type, value]: each SELECTed, and inserted into a table column of that type. */
const TYPES: [string, string, unknown][] = [
  ["toIntervalNanosecond(toInt64(-9223372036854775808))", "IntervalNanosecond", I64_MIN],
  ["toIntervalDay(-1)", "IntervalDay", -1n],
  ["toIntervalYear(toInt64(9223372036854775807))", "IntervalYear", I64_MAX],
  ["toBFloat16(1.5)", "BFloat16", 1.5],
  ["toBFloat16(-0.)", "BFloat16", -0],
  ["toBFloat16(inf)", "BFloat16", Number.POSITIVE_INFINITY],
  ["reinterpret(toUInt16(1), 'BFloat16')", "BFloat16", 2 ** -133],
  // CAST, not toTime: before 26.8 toTime is the DateTime to time-of-day function.
  ["CAST(-1 AS Time)", "Time", -1],
  ["CAST('25:00:01' AS Time)", "Time", 90001],
  ["toTime64('-999:59:59.999999999', 9)", "Time64(9)", -3599999999999999n],
  ["toTime64('25:00:01.5', 3)", "Time64(3)", 90001500n],
  ["CAST((1.5, -2) AS Point)", "Point", [1.5, -2]],
  [
    "CAST([(0, 0), (1, 0), (1, 1)] AS Ring)",
    "Ring",
    [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
  ],
  ["CAST([(0, 1)] AS LineString)", "LineString", [[0, 1]]],
  ["CAST([[(0, 1)], []] AS MultiLineString)", "MultiLineString", [[[0, 1]], []]],
  [
    "CAST([[(0, 0), (1, 1)]] AS Polygon)",
    "Polygon",
    [
      [
        [0, 0],
        [1, 1],
      ],
    ],
  ],
  ["CAST([[[(2, 3)]], []] AS MultiPolygon)", "MultiPolygon", [[[[2, 3]]], []]],
  ["CAST([(1, 2)] AS Array(Point))", "Array(Point)", [[1, 2]]],
  ["()", "Tuple()", []],
  ["[(), ()]", "Array(Tuple())", [[], []]],
  ["CAST(7 AS SimpleAggregateFunction(sum, UInt64))", "SimpleAggregateFunction(sum, UInt64)", 7n],
];

const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function rows(conn: Connection, sql: string, settings = {}): Promise<unknown[][]> {
  const out: unknown[][] = [];
  for await (const b of await conn.query(sql, { settings })) {
    for (let i = 0; i < b.rows; i++) out.push(b.columns.map((c) => c.at(i)));
  }
  return out;
}

function col(type: string, values: unknown[]): Column<unknown> {
  const c = createColumn(type);
  for (const v of values) c.append(v);
  return c;
}

describe.each(TRANSPORTS)("added types over %s (integration)", (transport) => {
  async function open(extra: ConnectOptions = {}): Promise<Connection> {
    const conn = await connect({ ...parseConnectionUrl(urlOf(transport)), ...extra });
    conns.push(conn);
    return conn;
  }

  it("selects each type", async () => {
    const conn = await open({ settings: SETTINGS });
    const res = await conn.query(`SELECT ${TYPES.map(([e], i) => `${e} AS c${i}`).join(", ")}`);
    expect(res.columns).toEqual(TYPES.map(([, type], i) => ({ name: `c${i}`, type })));
    const got: unknown[][] = [];
    for await (const b of res) {
      for (let i = 0; i < b.rows; i++) got.push(b.columns.map((c) => c.at(i)));
    }
    expect(got).toHaveLength(1);
    TYPES.forEach(([expr, , value], i) => {
      expect({ expr, value: got[0]?.[i] }).toEqual({ expr, value });
    });
  });

  it("inserts each type into a table and reads it back", async () => {
    const conn = await open({ settings: SETTINGS });
    const t = `chconn_ts_added_types_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(
      `CREATE TABLE ${t} (${TYPES.map(([, type], i) => `c${i} ${type}`).join(", ")})
        ENGINE = MergeTree ORDER BY tuple()`,
    );
    const columns: Record<string, Column<unknown>> = {};
    TYPES.forEach(([, type, value], i) => {
      columns[`c${i}`] = col(type, [value, value]);
    });
    await conn.insert(`INSERT INTO ${t} VALUES`, columns);
    const got = await rows(conn, `SELECT * FROM ${t}`);
    expect(got).toHaveLength(2);
    // Version rule BFLOAT16_NEGATIVE_ZERO_STORED: 25.8 and 26.3 store the BFloat16 -0 as +0.
    const stored = (expr: string, value: unknown) =>
      expr === "toBFloat16(-0.)" && !BFLOAT16_NEGATIVE_ZERO_STORED ? 0 : value;
    for (const row of got) {
      TYPES.forEach(([expr, , value], i) => {
        expect({ expr, value: row[i] }).toEqual({ expr, value: stored(expr, value) });
      });
    }
    // The server stored what was sent: compare in SQL too.
    const same = TYPES.map(([e, type], i) =>
      type === "Tuple()" || type === "Array(Tuple())" ? "1" : `c${i} = ${e}`,
    );
    expect(await rows(conn, `SELECT ${same.join(" AND ")} FROM ${t}`)).toEqual([[1], [1]]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("round-trips SimpleAggregateFunction through an AggregatingMergeTree", async () => {
    const conn = await open();
    const t = `chconn_ts_simple_agg_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(
      `CREATE TABLE ${t} (k UInt8, s SimpleAggregateFunction(sum, UInt64),
        lc SimpleAggregateFunction(anyLast, LowCardinality(Nullable(String))))
        ENGINE = AggregatingMergeTree ORDER BY k`,
    );
    const ins = {
      k: col("UInt8", [1, 1, 2]),
      s: col("SimpleAggregateFunction(sum, UInt64)", [2n, 3n, 18446744073709551615n]),
      lc: col("SimpleAggregateFunction(anyLast, LowCardinality(Nullable(String)))", [
        "a",
        "b",
        null,
      ]),
    };
    await conn.insert(`INSERT INTO ${t} VALUES`, ins);
    const res = await conn.query(`SELECT k, s, lc FROM ${t} FINAL ORDER BY k`);
    expect(res.columns.map((c) => c.type)).toEqual([
      "UInt8",
      "SimpleAggregateFunction(sum, UInt64)",
      "SimpleAggregateFunction(anyLast, LowCardinality(Nullable(String)))",
    ]);
    const got: unknown[][] = [];
    for await (const b of res) {
      for (let i = 0; i < b.rows; i++) got.push(b.columns.map((c) => c.at(i)));
    }
    expect(got).toEqual([
      [1, 5n, "b"],
      [2, 18446744073709551615n, null],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("round-trips Nullable(Point) and Nullable(Tuple()) where the server has Nullable Tuples", async () => {
    const conn = await open();
    // Version rule: Nullable(Tuple) needs enable_nullable_tuple_type (26.8) or
    // allow_experimental_nullable_tuple_type (26.3); 26.2 has neither. Without one the server
    // refuses the type, and that is what is checked instead.
    const names = (await rows(
      conn,
      `SELECT name FROM system.settings WHERE name IN
        ('enable_nullable_tuple_type', 'allow_experimental_nullable_tuple_type') ORDER BY name DESC`,
    )) as [string][];
    const name = names[0]?.[0];
    if (name === undefined) {
      await expect(rows(conn, "SELECT CAST(NULL AS Nullable(Point))")).rejects.toBeInstanceOf(
        ClickHouseError,
      );
      return;
    }
    const settings = { [name]: 1 };
    const t = `chconn_ts_nullable_point_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(
      `CREATE TABLE ${t} (p Nullable(Point), e Nullable(Tuple()), a Array(Nullable(Point)))
        ENGINE = Memory`,
      { settings },
    );
    await conn.insert(`INSERT INTO ${t} VALUES`, {
      p: col("Nullable(Point)", [null, [1.5, 2]]),
      e: col("Nullable(Tuple())", [[], null]),
      a: col("Array(Nullable(Point))", [[null, [3, 4]], []]),
    });
    expect(await rows(conn, `SELECT p, e, a, isNull(p), isNull(e) FROM ${t}`, settings)).toEqual([
      [null, [], [null, [3, 4]], 1, 0],
      [[1.5, 2], null, [], 0, 1],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });
});
