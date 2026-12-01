import { BigIntColumn, IntColumn } from "./numeric.js";

/** Time: Int32 seconds, signed and not bounded to a day (the server prints at most ±999:59:59). */
export class TimeColumn extends IntColumn<Int32Array> {
  constructor() {
    super(Int32Array, "Time", -0x80000000, 0x7fffffff);
  }
}

/** Time64(p): Int64 ticks of 10^-p seconds, read and appended as raw ticks. */
export class Time64Column extends BigIntColumn<BigInt64Array> {
  constructor(precision: number) {
    if (!Number.isInteger(precision) || precision < 0 || precision > 9) {
      throw new RangeError(`Time64 precision must be an integer in 0..9, got ${precision}`);
    }
    super(BigInt64Array, `Time64(${precision})`, -(1n << 63n), (1n << 63n) - 1n);
  }
}
