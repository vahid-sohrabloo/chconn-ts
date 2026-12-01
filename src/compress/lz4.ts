import { DecodeError } from "../errors.js";

/** Minimum match length. */
const MIN_MATCH = 4;
/** The last match must start at least this many bytes before the end of the input. */
const MF_LIMIT = 12;
/** The last this-many bytes are always literals. */
const LAST_LITERALS = 5;
const MAX_OFFSET = 65535;
const HASH_LOG = 16;

function writeLength(out: Uint8Array, op: number, n: number): number {
  while (n >= 255) {
    out[op++] = 255;
    n -= 255;
  }
  out[op++] = n;
  return op;
}

/** Literal runs up to this long are copied with a loop: a set() call costs more. */
const SHORT_LITERALS = 32;
/** LZ4's skip trigger: after 2^6 misses in a row, the scan steps 2 bytes, then 3, ... */
const SKIP_TRIGGER = 6;

/** Compresses `src` into one raw LZ4 block (no frame header). Greedy, 64 Ki-entry hash table. */
export function lz4CompressBlock(src: Uint8Array): Uint8Array {
  const n = src.length;
  const out = new Uint8Array(n + Math.ceil(n / 255) + 16);
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  let op = 0;
  let anchor = 0;

  if (n > MF_LIMIT) {
    const table = new Int32Array(1 << HASH_LOG).fill(-1);
    const matchStartLimit = n - MF_LIMIT;
    const matchEndLimit = n - LAST_LITERALS;
    let ip = 0;
    let misses = 1 << SKIP_TRIGGER;
    while (ip < matchStartLimit) {
      const seq = dv.getUint32(ip, true);
      const h = Math.imul(seq, 2654435761) >>> (32 - HASH_LOG);
      const ref = table[h] as number;
      table[h] = ip;
      if (ref < 0 || ip - ref > MAX_OFFSET || dv.getUint32(ref, true) !== seq) {
        // Step further the longer nothing matches, as LZ4 does, so incompressible data is fast.
        ip += misses++ >>> SKIP_TRIGGER;
        continue;
      }
      misses = 1 << SKIP_TRIGGER;
      let end = ip + MIN_MATCH;
      let r = ref + MIN_MATCH;
      while (end + 4 <= matchEndLimit && dv.getUint32(end, true) === dv.getUint32(r, true)) {
        end += 4;
        r += 4;
      }
      while (end < matchEndLimit && src[end] === src[r]) {
        end++;
        r++;
      }

      // One sequence: token, literal length, literals, offset, match length.
      const litLen = ip - anchor;
      const tokenPos = op++;
      let token = Math.min(litLen, 15) << 4;
      if (litLen >= 15) op = writeLength(out, op, litLen - 15);
      if (litLen <= SHORT_LITERALS) {
        for (let k = 0; k < litLen; k++) out[op + k] = src[anchor + k] as number;
      } else {
        out.set(src.subarray(anchor, ip), op);
      }
      op += litLen;
      const offset = ip - ref;
      out[op++] = offset & 0xff;
      out[op++] = offset >>> 8;
      const ml = end - ip - MIN_MATCH;
      token |= Math.min(ml, 15);
      if (ml >= 15) op = writeLength(out, op, ml - 15);
      out[tokenPos] = token;
      ip = end;
      anchor = ip;
    }
  }

  // The last literals.
  const litLen = n - anchor;
  out[op++] = Math.min(litLen, 15) << 4;
  if (litLen >= 15) op = writeLength(out, op, litLen - 15);
  out.set(src.subarray(anchor, n), op);
  op += litLen;
  return out.slice(0, op);
}

/**
 * Decompresses one raw LZ4 block that must expand to exactly `decompressedSize` bytes. Every
 * length and offset is bounds-checked; any corruption throws `DecodeError`.
 */
/** Copies up to this many bytes with a loop instead of `set`/`copyWithin`. */
const SHORT_COPY = 32;

export function lz4DecompressBlock(src: Uint8Array, decompressedSize: number): Uint8Array {
  if (!Number.isSafeInteger(decompressedSize) || decompressedSize < 0) {
    throw new DecodeError(`lz4: invalid decompressed size ${decompressedSize}`);
  }
  const out = new Uint8Array(decompressedSize);
  const srcLen = src.length;
  let ip = 0;
  let op = 0;
  for (;;) {
    if (ip >= srcLen) throw new DecodeError("lz4: block ends without a final literal run");
    const token = src[ip++] as number;

    let litLen = token >>> 4;
    if (litLen === 15) {
      let b: number;
      do {
        if (ip >= srcLen) throw new DecodeError("lz4: truncated literal length");
        b = src[ip++] as number;
        litLen += b;
      } while (b === 255);
    }
    if (litLen > srcLen - ip) throw new DecodeError("lz4: literal run past the end of the block");
    if (litLen > decompressedSize - op) {
      throw new DecodeError("lz4: literal run past the declared size");
    }
    if (litLen <= SHORT_COPY) {
      // A call to set() costs more than a short byte loop, and most literal runs are short.
      for (let k = 0; k < litLen; k++) out[op + k] = src[ip + k] as number;
    } else {
      out.set(src.subarray(ip, ip + litLen), op);
    }
    ip += litLen;
    op += litLen;
    if (ip === srcLen) break;

    if (srcLen - ip < 2) throw new DecodeError("lz4: truncated match offset");
    const offset = (src[ip] as number) | ((src[ip + 1] as number) << 8);
    ip += 2;
    if (offset === 0 || offset > op) throw new DecodeError(`lz4: invalid match offset ${offset}`);

    let matchLen = token & 0x0f;
    if (matchLen === 15) {
      let b: number;
      do {
        if (ip >= srcLen) throw new DecodeError("lz4: truncated match length");
        b = src[ip++] as number;
        matchLen += b;
      } while (b === 255);
    }
    matchLen += MIN_MATCH;
    if (matchLen > decompressedSize - op)
      throw new DecodeError("lz4: match past the declared size");

    let from = op - offset;
    if (offset >= matchLen && matchLen > SHORT_COPY) {
      out.copyWithin(op, from, from + matchLen);
      op += matchLen;
    } else {
      const end = op + matchLen;
      while (op < end) out[op++] = out[from++] as number;
    }
  }
  if (op !== decompressedSize) {
    throw new DecodeError(`lz4: decompressed ${op} bytes, expected ${decompressedSize}`);
  }
  return out;
}
