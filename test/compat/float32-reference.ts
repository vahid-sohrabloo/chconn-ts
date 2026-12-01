// A slow, exact reference for ClickHouse's Float32 text, written independently of the renderer:
// the shortest decimal inside x's Float32 rounding interval (boundaries included when x's mantissa
// is even), the closest to x among those, ties to the even digits. All comparisons are on exact
// rationals (BigInt).

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
const pow10 = (n: number): bigint => 10n ** BigInt(n);

/** The sign of D*10^k - N*2^e. */
function cmp(D: bigint, k: number, N: bigint, e: number): number {
  let a = D;
  let b = N;
  if (k >= 0) a *= pow10(k);
  else b *= pow10(-k);
  if (e >= 0) b <<= BigInt(e);
  else a <<= BigInt(-e);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Float32 `x` (finite) as ClickHouse prints it. */
export function referenceFloat32Text(x: number): string {
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  const ax = Math.abs(x);
  f32[0] = ax;
  const bits = u32[0] as number;
  const exp = bits >>> 23;
  const mant = bits & 0x7fffff;
  const M = BigInt(exp === 0 ? mant : mant | 0x800000);
  // x, and its interval's ends, in units of 2^e.
  const e = (exp === 0 ? -149 : exp - 150) - 2;
  const X = M * 4n;
  const lo = mant === 0 && exp > 1 ? X - 1n : X - 2n;
  const hi = X + 2n;
  const closed = M % 2n === 0n;
  const inside = (D: bigint, k: number): boolean => {
    const a = cmp(D, k, lo, e);
    const b = cmp(D, k, hi, e);
    return closed ? a >= 0 && b <= 0 : a > 0 && b < 0;
  };
  for (let p = 1; p <= 9; p++) {
    // 10^(p-1) <= x / 10^k < 10^p
    let k = Math.floor(Math.log10(ax)) - (p - 1);
    while (cmp(pow10(p - 1), k, X, e) > 0) k--;
    while (cmp(pow10(p), k, X, e) <= 0) k++;
    // x / 10^k = num / den; D = its floor
    let num = X;
    let den = 1n;
    if (e >= 0) num <<= BigInt(e);
    else den <<= BigInt(-e);
    if (k >= 0) den *= pow10(k);
    else num *= pow10(-k);
    const D = num / den;
    const below = inside(D, k);
    const above = inside(D + 1n, k);
    if (!below && !above) continue;
    let best = below ? D : D + 1n;
    if (below && above) {
      const r = num - D * den; // distance to D, times den
      const s = den - r; // distance to D + 1, times den
      best = r < s ? D : r > s ? D + 1n : D % 2n === 0n ? D : D + 1n;
    }
    const v = Number(`${best}e${k}`);
    return (x < 0 ? "-" : "") + String(v).replace("e+", "e");
  }
  throw new Error("unreachable: nine digits always fit the interval");
}
