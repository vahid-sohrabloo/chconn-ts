import { BigIntColumn } from "./numeric.js";

export type IntervalUnit =
  | "Nanosecond"
  | "Microsecond"
  | "Millisecond"
  | "Second"
  | "Minute"
  | "Hour"
  | "Day"
  | "Week"
  | "Month"
  | "Quarter"
  | "Year";

/** @internal The units of ClickHouse's Interval types. */
export const INTERVAL_UNITS: ReadonlySet<string> = new Set<IntervalUnit>([
  "Nanosecond",
  "Microsecond",
  "Millisecond",
  "Second",
  "Minute",
  "Hour",
  "Day",
  "Week",
  "Month",
  "Quarter",
  "Year",
]);

/** Interval<unit>: an Int64 count of `unit`s; the unit is in `type` only. */
export class IntervalColumn extends BigIntColumn<BigInt64Array> {
  constructor(unit: IntervalUnit) {
    if (!INTERVAL_UNITS.has(unit)) throw new RangeError(`unknown Interval unit ${String(unit)}`);
    super(BigInt64Array, `Interval${unit}`, -(1n << 63n), (1n << 63n) - 1n);
  }
}
