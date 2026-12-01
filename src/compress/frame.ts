import { DecodeError } from "../errors.js";
import { cityHash128Into } from "./cityhash.js";
import { lz4CompressBlock, lz4DecompressBlock } from "./lz4.js";

export type CompressionMethod = "none" | "lz4" | "zstd";

const METHOD_NONE = 0x02;
const METHOD_LZ4 = 0x82;
const METHOD_ZSTD = 0x90;

/** @internal */
export const CHECKSUM_SIZE = 16;
/** Method byte + u32 compressed size + u32 decompressed size. */
const COMPRESS_HEADER_SIZE = 9;
const HEADER_SIZE = CHECKSUM_SIZE + COMPRESS_HEADER_SIZE;
/** @internal Checksum + method + both sizes: the bytes needed to know a frame's length. */
export const FRAME_HEADER_SIZE = HEADER_SIZE;
/** chconn's BlockMaxSize: the largest decompressed payload of one frame. */
export const BLOCK_MAX_SIZE = 128 * 1024 * 1024;
/** Largest valid compressed size: the LZ4 worst case for BLOCK_MAX_SIZE, plus the header. */
const MAX_COMPRESSED_SIZE =
  BLOCK_MAX_SIZE + Math.ceil(BLOCK_MAX_SIZE / 255) + 16 + COMPRESS_HEADER_SIZE;

/**
 * @internal A ZSTD implementation. This folder stays runtime-agnostic, so the transport registers
 * one (`src/transport/zstd.ts`) where the runtime has it.
 */
export interface ZstdCodec {
  compress(data: Uint8Array): Uint8Array;
  /** As `compress`, off the main thread where the runtime can. */
  compressAsync(data: Uint8Array): Promise<Uint8Array>;
  /** Must not produce more than `maxBytes` bytes; throws on corrupt input. */
  decompress(data: Uint8Array, maxBytes: number): Uint8Array;
}

let zstd: ZstdCodec | undefined;

/** @internal */
export function registerZstd(codec: ZstdCodec | undefined): void {
  zstd = codec;
}

/** @internal Returns the ZSTD codec; throws RangeError when this runtime has none. */
export function checkZstd(): ZstdCodec {
  if (zstd === undefined) {
    throw new RangeError("ZSTD compression needs ZSTD in node:zlib, which this runtime lacks");
  }
  return zstd;
}

/** Encodes `data` as one ClickHouse compressed frame. Callers split data above 128 MiB. */
export function encodeFrame(data: Uint8Array, method: CompressionMethod): Uint8Array {
  if (method !== "lz4" && method !== "none" && method !== "zstd") {
    throw new RangeError(`unknown compression method ${JSON.stringify(method)}`);
  }
  if (data.length > BLOCK_MAX_SIZE) {
    throw new RangeError(`frame data is ${data.length} bytes; the maximum is ${BLOCK_MAX_SIZE}`);
  }
  let payload = data;
  if (method === "lz4") payload = lz4CompressBlock(data);
  if (method === "zstd") payload = checkZstd().compress(data);
  const code = method === "lz4" ? METHOD_LZ4 : method === "zstd" ? METHOD_ZSTD : METHOD_NONE;
  return frameAround(payload, data.length, code);
}

/**
 * @internal As `encodeFrame`, but a ZSTD payload is compressed off the main thread. `data` must
 * not change until the promise settles.
 */
export async function encodeFrameAsync(
  data: Uint8Array,
  method: CompressionMethod,
): Promise<Uint8Array> {
  if (method !== "zstd") return encodeFrame(data, method);
  if (data.length > BLOCK_MAX_SIZE) {
    throw new RangeError(`frame data is ${data.length} bytes; the maximum is ${BLOCK_MAX_SIZE}`);
  }
  return frameAround(await checkZstd().compressAsync(data), data.length, METHOD_ZSTD);
}

/** A frame holding `payload`: checksum, method, sizes, payload. */
function frameAround(payload: Uint8Array, decompressed: number, method: number): Uint8Array {
  const frame = new Uint8Array(HEADER_SIZE + payload.length);
  const dv = new DataView(frame.buffer);
  frame[CHECKSUM_SIZE] = method;
  dv.setUint32(17, payload.length + COMPRESS_HEADER_SIZE, true);
  dv.setUint32(21, decompressed, true);
  frame.set(payload, HEADER_SIZE);
  const sum = new Uint32Array(4);
  cityHash128Into(frame.subarray(CHECKSUM_SIZE), sum);
  for (let i = 0; i < 4; i++) dv.setUint32(i * 4, sum[i] as number, true);
  return frame;
}

function hex128(lo0: number, lo1: number, hi0: number, hi1: number): string {
  const h = (v: number) => (v >>> 0).toString(16).padStart(8, "0");
  return `${h(lo1)}${h(lo0)}:${h(hi1)}${h(hi0)}`;
}

/**
 * Splits a byte stream into ClickHouse compressed frames and returns their decompressed
 * payloads. Chunks may be split at any byte. Payloads never alias pushed chunks. Buffering is
 * bounded by one frame. After any error the stream is corrupt: every later `push` and `end`
 * throws.
 */
export class FrameDecoder {
  /** Pending input; every chunk retained across pushes is an owned copy. */
  private chunks: Uint8Array[] = [];
  /** Read position inside `chunks[0]`. */
  private head = 0;
  private buffered = 0;
  /** Total size of the frame whose header has been read, or -1. */
  private frameSize = -1;
  private readonly header = new Uint8Array(HEADER_SIZE);
  private readonly sum = new Uint32Array(4);
  private failed = false;

  push(chunk: Uint8Array): Uint8Array[] {
    this.checkUsable();
    try {
      return this.decode(chunk);
    } catch (e) {
      this.failed = true;
      throw e;
    }
  }

  /** Throws `DecodeError` if the stream stopped inside a frame. */
  end(): void {
    this.checkUsable();
    if (this.buffered > 0) {
      throw new DecodeError(`truncated compressed frame: ${this.buffered} bytes left over`);
    }
  }

  private checkUsable(): void {
    if (this.failed) throw new DecodeError("FrameDecoder is unusable after a previous error");
  }

  private decode(chunk: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (chunk.length === 0) return out;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    for (;;) {
      if (this.frameSize < 0) {
        if (this.buffered < HEADER_SIZE) break;
        this.frameSize = CHECKSUM_SIZE + this.readHeader();
      }
      if (this.buffered < this.frameSize) break;
      const [frame, owned] = this.take(this.frameSize);
      this.frameSize = -1;
      out.push(this.decodeFrame(frame, owned));
    }
    // Keep a copy of whatever is left of the caller's chunk.
    const last = this.chunks.length - 1;
    if (last >= 0 && this.chunks[last] === chunk) {
      const start = last === 0 ? this.head : 0;
      this.chunks[last] = chunk.slice(start);
      if (last === 0) this.head = 0;
    }
    return out;
  }

  /** Validates the buffered header and returns the declared compressed size. */
  private readHeader(): number {
    const h = this.header;
    let filled = 0;
    let off = this.head;
    for (const c of this.chunks) {
      const n = Math.min(c.length - off, HEADER_SIZE - filled);
      h.set(c.subarray(off, off + n), filled);
      filled += n;
      off = 0;
      if (filled === HEADER_SIZE) break;
    }
    return checkFrameHeader(h);
  }

  /** Removes `n` buffered bytes; returns them and whether they are an owned copy. */
  private take(n: number): [Uint8Array, boolean] {
    this.buffered -= n;
    const first = this.chunks[0] as Uint8Array;
    if (first.length - this.head >= n) {
      const view = first.subarray(this.head, this.head + n);
      this.head += n;
      if (this.head === first.length) {
        this.chunks.shift();
        this.head = 0;
      }
      return [view, false];
    }
    const buf = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const c = this.chunks[0] as Uint8Array;
      const k = Math.min(c.length - this.head, n - filled);
      buf.set(c.subarray(this.head, this.head + k), filled);
      filled += k;
      this.head += k;
      if (this.head === c.length) {
        this.chunks.shift();
        this.head = 0;
      }
    }
    return [buf, true];
  }

  private decodeFrame(frame: Uint8Array, owned: boolean): Uint8Array {
    return decodeFrame(frame, owned, this.sum);
  }
}

/**
 * @internal Validates a frame header (the first FRAME_HEADER_SIZE bytes of a frame) and returns the
 * declared compressed size, which counts from the method byte: the frame is CHECKSUM_SIZE + that.
 */
export function checkFrameHeader(h: Uint8Array): number {
  const dv = new DataView(h.buffer, h.byteOffset, HEADER_SIZE);
  const compressed = dv.getUint32(17, true);
  const decompressed = dv.getUint32(21, true);
  if (compressed < COMPRESS_HEADER_SIZE || compressed > MAX_COMPRESSED_SIZE) {
    throw new DecodeError(`invalid compressed frame size: ${compressed}`);
  }
  if (decompressed > BLOCK_MAX_SIZE) {
    throw new DecodeError(
      `decompressed frame size ${decompressed} exceeds the maximum ${BLOCK_MAX_SIZE}`,
    );
  }
  // Each LZ4 input byte yields at most 255 output bytes, so a tiny frame cannot force a huge
  // allocation. Checked before the payload is buffered or decoded.
  const payload = compressed - COMPRESS_HEADER_SIZE;
  const maxExpansion = 255 * payload + 16;
  if (h[CHECKSUM_SIZE] === METHOD_LZ4 && decompressed > maxExpansion) {
    throw new DecodeError(
      `LZ4 frame declares ${decompressed} decompressed bytes but ${payload} compressed bytes ` +
        `expand to at most ${maxExpansion}`,
    );
  }
  return compressed;
}

/** @internal The decompressed size a valid frame header declares. */
export function frameDecompressedSize(h: Uint8Array): number {
  return new DataView(h.buffer, h.byteOffset, HEADER_SIZE).getUint32(21, true);
}

/**
 * @internal Verifies one whole frame's checksum and returns its decompressed payload, which never
 * aliases `frame` unless `owned` says `frame` is already a private copy. `sum` is scratch space.
 */
export function decodeFrame(frame: Uint8Array, owned: boolean, sum: Uint32Array): Uint8Array {
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const s = sum;
  cityHash128Into(frame.subarray(CHECKSUM_SIZE), s);
  const w0 = dv.getUint32(0, true);
  const w1 = dv.getUint32(4, true);
  const w2 = dv.getUint32(8, true);
  const w3 = dv.getUint32(12, true);
  if (w0 !== s[0] || w1 !== s[1] || w2 !== s[2] || w3 !== s[3]) {
    throw new DecodeError(
      `compressed frame checksum mismatch: frame says ${hex128(w0, w1, w2, w3)}, ` +
        `data hashes to ${hex128(s[0] as number, s[1] as number, s[2] as number, s[3] as number)} (low:high)`,
    );
  }
  const decompressed = dv.getUint32(21, true);
  const payload = frame.subarray(HEADER_SIZE);
  switch (frame[CHECKSUM_SIZE]) {
    case METHOD_NONE:
      if (payload.length !== decompressed) {
        throw new DecodeError(
          `uncompressed frame holds ${payload.length} bytes but declares ${decompressed}`,
        );
      }
      return owned ? payload : payload.slice();
    case METHOD_LZ4:
      return lz4DecompressBlock(payload, decompressed);
    case METHOD_ZSTD:
      return zstdDecompress(payload, decompressed);
    default:
      throw new DecodeError(
        `unknown compression method: 0x${(frame[CHECKSUM_SIZE] as number).toString(16).padStart(2, "0")}`,
      );
  }
}

function zstdDecompress(payload: Uint8Array, decompressed: number): Uint8Array {
  if (zstd === undefined) {
    throw new DecodeError("the server sent a ZSTD frame, but this runtime has no ZSTD");
  }
  let out: Uint8Array;
  try {
    // The limit stops a frame that inflates past its declared size before it allocates more.
    out = zstd.decompress(payload, decompressed);
  } catch (e) {
    throw new DecodeError(`zstd: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (out.length !== decompressed) {
    throw new DecodeError(`zstd: decompressed ${out.length} bytes, expected ${decompressed}`);
  }
  return out;
}
