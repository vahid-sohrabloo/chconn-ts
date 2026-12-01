import * as zlib from "node:zlib";
import type { ZstdCodec } from "../compress/frame.js";

/** ClickHouse's default ZSTD level (`network_zstd_compression_level`). */
const LEVEL = 1;

/** ZSTD from `node:zlib`, or undefined where the runtime lacks it (some Bun and Deno versions). */
export const nodeZstd: ZstdCodec | undefined =
  typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function"
    ? {
        compress(data) {
          const out = zlib.zstdCompressSync(data, {
            params: { [zlib.constants.ZSTD_c_compressionLevel]: LEVEL },
          });
          return new Uint8Array(out.buffer, out.byteOffset, out.length);
        },
        compressAsync(data) {
          // zlib's async API compresses on the libuv thread pool.
          return new Promise((resolve, reject) => {
            zlib.zstdCompress(
              data,
              { params: { [zlib.constants.ZSTD_c_compressionLevel]: LEVEL } },
              (e, out) => {
                if (e) reject(e);
                else resolve(new Uint8Array(out.buffer, out.byteOffset, out.length));
              },
            );
          });
        },
        decompress(data, maxBytes) {
          // maxOutputLength must be at least 1.
          const out = zlib.zstdDecompressSync(data, { maxOutputLength: Math.max(maxBytes, 1) });
          return new Uint8Array(out.buffer, out.byteOffset, out.length);
        },
      }
    : undefined;
