/**
 * CityHash128 v1.0.2 — the version ClickHouse uses for frame checksums (it differs from later
 * CityHash releases). A faithful port of `CH128` from github.com/go-faster/city.
 *
 * 64-bit values are kept as (high, low) pairs of int32 numbers (int32 so V8 keeps them as small
 * integers instead of allocating heap numbers); bigint appears only at the API boundary. Each
 * 64-bit helper leaves its result in the module registers `H`/`L`.
 */

const K0H = 0xc3a5c85c | 0;
const K0L = 0x97cb3127 | 0;
const K1H = 0xb492b66f | 0;
const K1L = 0xbe98f273 | 0;
const K2H = 0x9ae16a3b | 0;
const K2L = 0x2f90404f | 0;
const K3H = 0xc949d7c7 | 0;
const K3L = 0x509e6557 | 0;
const KMH = 0x9ddfea08 | 0;
const KML = 0xeb382d69 | 0;

/** Result register of the last 64-bit helper. */
let H = 0;
let L = 0;

/** Result registers of the last 128-bit helper (weak32, murmur, seed128). */
let LoH = 0;
let LoL = 0;
let HiH = 0;
let HiL = 0;

function mul(ah: number, al: number, bh: number, bl: number): void {
  const a0 = al & 0xffff;
  const a1 = al >>> 16;
  const b0 = bl & 0xffff;
  const b1 = bl >>> 16;
  const p00 = a0 * b0;
  const p01 = a0 * b1;
  const p10 = a1 * b0;
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  L = (mid << 16) | (p00 & 0xffff);
  H =
    (a1 * b1 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16) + Math.imul(ah, bl) + Math.imul(al, bh)) |
    0;
}

function add(ah: number, al: number, bh: number, bl: number): void {
  const lo = (al >>> 0) + (bl >>> 0);
  L = lo | 0;
  H = (ah + bh + (lo > 0xffffffff ? 1 : 0)) | 0;
}

function sub(ah: number, al: number, bh: number, bl: number): void {
  const lo = (al >>> 0) - (bl >>> 0);
  L = lo | 0;
  H = (ah - bh - (lo < 0 ? 1 : 0)) | 0;
}

/** Rotate right by 0 < s < 64. */
function rot(h: number, l: number, s: number): void {
  if (s === 32) {
    H = l;
    L = h;
  } else if (s < 32) {
    L = (l >>> s) | (h << (32 - s));
    H = (h >>> s) | (l << (32 - s));
  } else {
    const t = s - 32;
    L = (h >>> t) | (l << (32 - t));
    H = (l >>> t) | (h << (32 - t));
  }
}

/** v ^ (v >> 47) */
function shiftMix(h: number, l: number): void {
  H = h;
  L = (l ^ (h >>> 15)) | 0;
}

/** Little-endian u64 at `i`. */
function load(dv: DataView, i: number): void {
  L = dv.getInt32(i, true);
  H = dv.getInt32(i + 4, true);
}

/** Hash128to64 / ch16. */
function ch16(uh: number, ul: number, vh: number, vl: number): void {
  mul((uh ^ vh) | 0, (ul ^ vl) | 0, KMH, KML);
  const ah = H;
  const al = (L ^ (H >>> 15)) | 0;
  mul((vh ^ ah) | 0, (vl ^ al) | 0, KMH, KML);
  const bh = H;
  const bl = (L ^ (H >>> 15)) | 0;
  mul(bh, bl, KMH, KML);
}

/** shiftMix(v * k1) * k1 */
function mixK1(h: number, l: number): void {
  mul(h, l, K1H, K1L);
  shiftMix(H, L);
  mul(H, L, K1H, K1L);
}

function ch0to16(dv: DataView, s: number, len: number): void {
  if (len > 8) {
    load(dv, s);
    const ah = H;
    const al = L;
    load(dv, s + len - 8);
    const bh = H;
    const bl = L;
    add(bh, bl, 0, len);
    rot(H, L, len);
    ch16(ah, al, H, L);
    H = (H ^ bh) | 0;
    L = (L ^ bl) | 0;
    return;
  }
  if (len >= 4) {
    const a = dv.getInt32(s, true);
    add(a >>> 29, (a << 3) | 0, 0, len);
    ch16(H, L, 0, dv.getInt32(s + len - 4, true));
    return;
  }
  if (len > 0) {
    const a = dv.getUint8(s);
    const b = dv.getUint8(s + (len >>> 1));
    const c = dv.getUint8(s + len - 1);
    const y = a + (b << 8);
    const z = len + (c << 2);
    mul(0, y, K2H, K2L);
    const th = H;
    const tl = L;
    mul(0, z, K3H, K3L);
    shiftMix((th ^ H) | 0, (tl ^ L) | 0);
    mul(H, L, K2H, K2L);
    return;
  }
  H = K2H;
  L = K2L;
}

/** weakHash32SeedsByte(s[p:p+32], a, b) → LoH/LoL, HiH/HiL. */
function weak32(dv: DataView, p: number, ah: number, al: number, bh: number, bl: number): void {
  load(dv, p);
  add(ah, al, H, L);
  ah = H;
  al = L;
  load(dv, p + 24);
  const zh = H;
  const zl = L;
  add(bh, bl, ah, al);
  add(H, L, zh, zl);
  rot(H, L, 21);
  bh = H;
  bl = L;
  const ch = ah;
  const cl = al;
  load(dv, p + 8);
  add(ah, al, H, L);
  ah = H;
  al = L;
  load(dv, p + 16);
  add(ah, al, H, L);
  ah = H;
  al = L;
  rot(ah, al, 44);
  add(bh, bl, H, L);
  bh = H;
  bl = L;
  add(ah, al, zh, zl);
  LoH = H;
  LoL = L;
  add(bh, bl, ch, cl);
  HiH = H;
  HiL = L;
}

/** chMurmur(s[off:off+len], seed) → LoH/LoL, HiH/HiL. */
function chMurmur(
  dv: DataView,
  off: number,
  len: number,
  seedLoH: number,
  seedLoL: number,
  seedHiH: number,
  seedHiL: number,
): void {
  let ah = seedLoH;
  let al = seedLoL;
  let bh = seedHiH;
  let bl = seedHiL;
  let ch: number;
  let cl: number;
  let dh: number;
  let dl: number;
  if (len <= 16) {
    mixK1(ah, al);
    ah = H;
    al = L;
    ch0to16(dv, off, len);
    const th = H;
    const tl = L;
    mul(bh, bl, K1H, K1L);
    add(H, L, th, tl);
    ch = H;
    cl = L;
    if (len >= 8) {
      load(dv, off);
      add(ah, al, H, L);
    } else {
      add(ah, al, ch, cl);
    }
    shiftMix(H, L);
    dh = H;
    dl = L;
  } else {
    load(dv, off + len - 8);
    add(H, L, K1H, K1L);
    ch16(H, L, ah, al);
    ch = H;
    cl = L;
    add(bh, bl, 0, len);
    const th = H;
    const tl = L;
    load(dv, off + len - 16);
    add(ch, cl, H, L);
    ch16(th, tl, H, L);
    dh = H;
    dl = L;
    add(ah, al, dh, dl);
    ah = H;
    al = L;
    let p = off;
    let l = len - 16;
    do {
      load(dv, p);
      mixK1(H, L);
      mul((ah ^ H) | 0, (al ^ L) | 0, K1H, K1L);
      ah = H;
      al = L;
      bh = (bh ^ ah) | 0;
      bl = (bl ^ al) | 0;
      load(dv, p + 8);
      mixK1(H, L);
      mul((ch ^ H) | 0, (cl ^ L) | 0, K1H, K1L);
      ch = H;
      cl = L;
      dh = (dh ^ ch) | 0;
      dl = (dl ^ cl) | 0;
      p += 16;
      l -= 16;
    } while (l > 0);
  }
  ch16(ah, al, ch, cl);
  ah = H;
  al = L;
  ch16(dh, dl, bh, bl);
  bh = H;
  bl = L;
  LoH = (ah ^ bh) | 0;
  LoL = (al ^ bl) | 0;
  ch16(bh, bl, ah, al);
  HiH = H;
  HiL = L;
}

/** CH128Seed(s[off:off+len], seed) → LoH/LoL, HiH/HiL. */
function seed128(
  dv: DataView,
  off: number,
  len: number,
  seedLoH: number,
  seedLoL: number,
  seedHiH: number,
  seedHiL: number,
): void {
  if (len < 128) {
    chMurmur(dv, off, len, seedLoH, seedLoL, seedHiH, seedHiL);
    return;
  }
  const end = off + len;
  let xh = seedLoH;
  let xl = seedLoL;
  let yh = seedHiH;
  let yl = seedHiL;
  mul(Math.floor(len / 0x100000000), len >>> 0, K1H, K1L);
  let zh = H;
  let zl = L;

  // v.Low = rot64(y^k1, 49)*k1 + s[0:8]
  rot((yh ^ K1H) | 0, (yl ^ K1L) | 0, 49);
  mul(H, L, K1H, K1L);
  let th = H;
  let tl = L;
  load(dv, off);
  add(th, tl, H, L);
  let vLh = H;
  let vLl = L;
  // v.High = rot64(v.Low, 42)*k1 + s[8:16]
  rot(vLh, vLl, 42);
  mul(H, L, K1H, K1L);
  th = H;
  tl = L;
  load(dv, off + 8);
  add(th, tl, H, L);
  let vHh = H;
  let vHl = L;
  // w.Low = rot64(y+z, 35)*k1 + x
  add(yh, yl, zh, zl);
  rot(H, L, 35);
  mul(H, L, K1H, K1L);
  add(H, L, xh, xl);
  let wLh = H;
  let wLl = L;
  // w.High = rot64(x + s[88:96], 53)*k1
  load(dv, off + 88);
  add(xh, xl, H, L);
  rot(H, L, 53);
  mul(H, L, K1H, K1L);
  let wHh = H;
  let wHl = L;

  let p = off;
  let rem = len;
  while (rem >= 128) {
    for (let roll = 0; roll < 2; roll++) {
      const q = p + roll * 64;
      // x = rot64(x+y+v.Low+s[16:24], 37)*k1
      add(xh, xl, yh, yl);
      add(H, L, vLh, vLl);
      th = H;
      tl = L;
      load(dv, q + 16);
      add(th, tl, H, L);
      rot(H, L, 37);
      mul(H, L, K1H, K1L);
      xh = H;
      xl = L;
      // y = rot64(y+v.High+s[48:56], 42)*k1
      add(yh, yl, vHh, vHl);
      th = H;
      tl = L;
      load(dv, q + 48);
      add(th, tl, H, L);
      rot(H, L, 42);
      mul(H, L, K1H, K1L);
      yh = H;
      yl = L;
      xh = (xh ^ wHh) | 0;
      xl = (xl ^ wHl) | 0;
      yh = (yh ^ vLh) | 0;
      yl = (yl ^ vLl) | 0;
      // z = rot64(z^w.Low, 33)
      rot((zh ^ wLh) | 0, (zl ^ wLl) | 0, 33);
      zh = H;
      zl = L;
      // v = weak(s, v.High*k1, x+w.Low)
      mul(vHh, vHl, K1H, K1L);
      th = H;
      tl = L;
      add(xh, xl, wLh, wLl);
      weak32(dv, q, th, tl, H, L);
      vLh = LoH;
      vLl = LoL;
      vHh = HiH;
      vHl = HiL;
      // w = weak(s[32:], z+w.High, y)
      add(zh, zl, wHh, wHl);
      weak32(dv, q + 32, H, L, yh, yl);
      wLh = LoH;
      wLl = LoL;
      wHh = HiH;
      wHl = HiL;
      // z, x = x, z
      th = zh;
      tl = zl;
      zh = xh;
      zl = xl;
      xh = th;
      xl = tl;
    }
    p += 128;
    rem -= 128;
  }

  // y += rot64(w.Low, 37)*k0 + z
  rot(wLh, wLl, 37);
  mul(H, L, K0H, K0L);
  add(H, L, zh, zl);
  add(yh, yl, H, L);
  yh = H;
  yl = L;
  // x += rot64(v.Low+z, 49)*k0
  add(vLh, vLl, zh, zl);
  rot(H, L, 49);
  mul(H, L, K0H, K0L);
  add(xh, xl, H, L);
  xh = H;
  xl = L;

  for (let i = 0; i < rem; ) {
    i += 32;
    // y = rot64(y-x, 42)*k0 + v.High
    sub(yh, yl, xh, xl);
    rot(H, L, 42);
    mul(H, L, K0H, K0L);
    add(H, L, vHh, vHl);
    yh = H;
    yl = L;
    // w.Low += t[len(t)-i+16:]
    load(dv, end - i + 16);
    add(wLh, wLl, H, L);
    wLh = H;
    wLl = L;
    // x = rot64(x, 49)*k0 + w.Low
    rot(xh, xl, 49);
    mul(H, L, K0H, K0L);
    add(H, L, wLh, wLl);
    xh = H;
    xl = L;
    // w.Low += v.Low
    add(wLh, wLl, vLh, vLl);
    wLh = H;
    wLl = L;
    // v = weak(t[len(t)-i:], v.Low, v.High)
    weak32(dv, end - i, vLh, vLl, vHh, vHl);
    vLh = LoH;
    vLl = LoL;
    vHh = HiH;
    vHl = HiL;
  }

  ch16(xh, xl, vLh, vLl);
  xh = H;
  xl = L;
  ch16(yh, yl, wLh, wLl);
  yh = H;
  yl = L;
  // Low = ch16(x+v.High, w.High) + y
  add(xh, xl, vHh, vHl);
  ch16(H, L, wHh, wHl);
  add(H, L, yh, yl);
  const lowH = H;
  const lowL = L;
  // High = ch16(x+w.High, y+v.High)
  add(xh, xl, wHh, wHl);
  th = H;
  tl = L;
  add(yh, yl, vHh, vHl);
  ch16(th, tl, H, L);
  HiH = H;
  HiL = L;
  LoH = lowH;
  LoL = lowL;
}

/**
 * @internal Writes CityHash128 of `data` into `out` as four uint32 words in wire order:
 * low (lo32, hi32), then high (lo32, hi32).
 */
export function cityHash128Into(data: Uint8Array, out: Uint32Array): void {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const len = data.length;
  if (len >= 16) {
    load(dv, 0);
    const sLh = (H ^ K3H) | 0;
    const sLl = (L ^ K3L) | 0;
    load(dv, 8);
    seed128(dv, 16, len - 16, sLh, sLl, H, L);
  } else if (len >= 8) {
    mul(0, len, K0H, K0L);
    const th = H;
    const tl = L;
    load(dv, 0);
    const sLh = (H ^ th) | 0;
    const sLl = (L ^ tl) | 0;
    load(dv, len - 8);
    seed128(dv, 0, 0, sLh, sLl, (H ^ K1H) | 0, (L ^ K1L) | 0);
  } else {
    seed128(dv, 0, len, K0H, K0L, K1H, K1L);
  }
  out[0] = LoL;
  out[1] = LoH;
  out[2] = HiL;
  out[3] = HiH;
}

/** CityHash128 v1.0.2 of `data`, as ClickHouse computes frame checksums. */
export function cityHash128(data: Uint8Array): { low: bigint; high: bigint } {
  const w = new Uint32Array(4);
  cityHash128Into(data, w);
  return {
    low: (BigInt(w[1] as number) << 32n) | BigInt(w[0] as number),
    high: (BigInt(w[3] as number) << 32n) | BigInt(w[2] as number),
  };
}
