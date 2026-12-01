import {
  CHECKSUM_SIZE,
  checkFrameHeader,
  decodeFrame,
  FRAME_HEADER_SIZE,
  frameDecompressedSize,
} from "../compress/frame.js";
import { DecodeError, MaxPendingBytesError, NeedMoreData } from "../errors.js";
import { ByteReader } from "../internal/bytes.js";

/** A compressed region being read: frames decompressed so far, concatenated. */
interface Region {
  /**
   * The header of every frame read so far, back to back. Each carries its frame's checksum, so on a
   * retry they show the same frames are at the same places.
   */
  heads: Uint8Array;
  /** Compressed bytes read so far, from the region's start. */
  consumed: number;
  frames: number;
  data: Uint8Array;
  length: number;
  /** Decompressed length `decode` needs before it is worth retrying (from its NeedMoreData). */
  needed: number;
}

/**
 * @internal The partly read region of one stream, kept across retries. A stream (a connection)
 * reads one region at a time, so one slot is enough. It is found again by its frame headers,
 * not by buffer and offset, because StreamDecoder moves pending bytes to a new buffer as it grows:
 * keyed by buffer, a large block's frames were decompressed again after every growth.
 */
export interface RegionCache {
  region?: Region | undefined;
}

const sum = new Uint32Array(4);

/** Whether the frames `region` read are at `start` in `buf`, header for header. */
function sameFrames(region: Region, buf: Uint8Array, start: number): boolean {
  let off = start;
  for (let f = 0; f < region.frames; f++) {
    const h = f * FRAME_HEADER_SIZE;
    if (buf.length - off < FRAME_HEADER_SIZE) return false;
    for (let i = 0; i < FRAME_HEADER_SIZE; i++) {
      if (region.heads[h + i] !== buf[off + i]) return false;
    }
    off += CHECKSUM_SIZE + checkFrameHeader(buf.subarray(off, off + FRAME_HEADER_SIZE));
  }
  return true;
}

/**
 * @internal Reads one compressed region (consecutive frames) from `r` and decodes it with
 * `decode`, which sees the concatenated decompressed bytes. Frames are pulled until `decode`
 * succeeds; it must consume every decompressed byte, which may total at most `maxBytes`. On
 * NeedMoreData the frames read so far stay in `cache`, so a retry (over the same bytes, in any
 * buffer) never decompresses a frame twice. On any error `r.offset` is restored.
 */
export function readCompressed<T>(
  r: ByteReader,
  decode: (inner: ByteReader) => T,
  maxBytes: number,
  cache: RegionCache = {},
): T {
  const buf = r.buffer;
  const start = r.offset;
  let region = cache.region;
  if (region === undefined || !sameFrames(region, buf, start)) {
    region = {
      heads: new Uint8Array(0),
      consumed: 0,
      frames: 0,
      data: new Uint8Array(0),
      length: 0,
      needed: 0,
    };
    cache.region = region;
  }
  try {
    for (;;) {
      if (region.frames > 0 && region.length >= region.needed) {
        const inner = new ByteReader(region.data.subarray(0, region.length));
        let value: T;
        try {
          value = decode(inner);
        } catch (e) {
          if (!(e instanceof NeedMoreData)) throw e;
          region.needed = Math.max(e.needed ?? 0, region.length + 1);
          continue;
        }
        if (inner.remaining() !== 0) throw new DecodeError("compressed region has trailing bytes");
        cache.region = undefined;
        r.offset = start + region.consumed;
        return value;
      }
      readFrame(buf, start, region, maxBytes);
    }
  } catch (e) {
    if (!(e instanceof NeedMoreData)) cache.region = undefined;
    r.offset = start;
    throw e;
  }
}

/** Appends the next frame's decompressed bytes to `region`; NeedMoreData if it is incomplete. */
function readFrame(buf: Uint8Array, start: number, region: Region, maxBytes: number): void {
  const off = start + region.consumed;
  if (buf.length - off < FRAME_HEADER_SIZE) throw new NeedMoreData(off + FRAME_HEADER_SIZE);
  const header = buf.subarray(off, off + FRAME_HEADER_SIZE);
  const size = CHECKSUM_SIZE + checkFrameHeader(header);
  const length = region.length + frameDecompressedSize(header);
  if (length > maxBytes) {
    throw new MaxPendingBytesError(
      `compressed region decompresses to more than the maximum ${maxBytes} bytes`,
    );
  }
  if (buf.length - off < size) throw new NeedMoreData(off + size);
  // `owned` lets an uncompressed frame return a view of `buf`: it is copied below anyway.
  const out = decodeFrame(buf.subarray(off, off + size), true, sum);
  if (length > region.data.length) {
    const next = new Uint8Array(Math.min(maxBytes, Math.max(2 * region.data.length, length)));
    next.set(region.data.subarray(0, region.length));
    region.data = next;
  }
  region.data.set(out, region.length);
  region.length = length;
  region.frames++;
  region.consumed += size;
  const heads = new Uint8Array(region.heads.length + FRAME_HEADER_SIZE);
  heads.set(region.heads);
  heads.set(header, region.heads.length);
  region.heads = heads;
}
