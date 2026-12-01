import type { Column } from "../columns/column.js";
import { ClickHouseError } from "../errors/clickhouse-error.js";
import { DecodeError, ProtocolError } from "../errors.js";
import { type Block, type BlockDecodeOptions, decodeBlock } from "../format/block.js";
import { DEFAULT_MAX_PENDING_BYTES } from "../format/stream-decoder.js";
import type { ByteReader } from "../internal/bytes.js";
import { type RegionCache, readCompressed } from "./compressed.js";
import {
  CLIENT_REVISION,
  REV_CLIENT_WRITE_INFO,
  REV_CUSTOM_SERIALIZATION,
  REV_SERVER_QUERY_TIME_IN_PROGRESS,
  REV_TOTAL_BYTES_IN_PROGRESS,
  ServerPacket,
} from "./constants.js";
import { decodeServerHello, type ServerInfo } from "./hello.js";

/** Query progress reported by the server. Counters are deltas since the previous report. */
export interface Progress {
  readRows: bigint;
  readBytes: bigint;
  totalRowsToRead: bigint;
  totalBytesToRead: bigint;
  writtenRows: bigint;
  writtenBytes: bigint;
  /** Server-side elapsed time in nanoseconds. */
  elapsedNs: bigint;
}

/** Query profile summary reported by the server. */
export interface ProfileInfo {
  rows: bigint;
  blocks: bigint;
  bytes: bigint;
  appliedLimit: boolean;
  rowsBeforeLimit: bigint;
  calculatedRowsBeforeLimit: boolean;
}

/** @internal */
export type ServerMessage =
  | { kind: "hello"; info: ServerInfo & { revision: number } }
  | { kind: "data"; block: Block }
  | { kind: "totals"; block: Block }
  | { kind: "extremes"; block: Block }
  | { kind: "exception"; error: ClickHouseError }
  | { kind: "progress"; progress: Progress }
  | { kind: "pong" }
  | { kind: "end" }
  | { kind: "profileInfo"; info: ProfileInfo }
  | { kind: "log"; block: Block }
  | { kind: "profileEvents"; block: Block }
  | { kind: "tableColumns"; table: string; description: string }
  | { kind: "timezone"; timezone: string };

/** @internal */
export interface PacketContext {
  /** Negotiated protocol revision. */
  revision: number;
  /** Whether the query enabled compression (Data/Totals/Extremes bodies are framed). */
  compression: boolean;
  /** Columns to decode `data` blocks into; other blocks always get fresh columns. */
  into?: readonly Column<unknown>[];
  /** Largest decompressed size of one compressed block. Default 256 MiB (StreamDecoder's default). */
  maxBlockBytes?: number;
  /** The stream's partly read compressed block, kept across decode retries. */
  regions?: RegionCache;
}

/** UVarInt as bigint: progress and profile counters are UInt64. */
function uvarint64(r: ByteReader): bigint {
  let value = 0n;
  let shift = 0n;
  for (let i = 0; ; i++) {
    const b = r.u8();
    value |= BigInt(b & 0x7f) << shift;
    if (b < 0x80) break;
    if (i === 9) throw new DecodeError("varint longer than 10 bytes");
    shift += 7n;
  }
  if (value > 0xffff_ffff_ffff_ffffn) throw new DecodeError("varint exceeds UInt64");
  return value;
}

/** Exception chain, read iteratively so a deep chain cannot overflow the stack. */
function readException(r: ByteReader): ClickHouseError {
  const chain: {
    code: number;
    serverName: string;
    message: string;
    stackTrace: string;
    text: string;
  }[] = [];
  for (;;) {
    const code = r.i32();
    const serverName = r.string();
    // As chconn: drop a leading "<name>:" and surrounding whitespace.
    let text = r.string();
    if (text.startsWith(`${serverName}:`)) text = text.slice(serverName.length + 1);
    // The HTTP interface prints the message after "<name>: ", so without that one space.
    if (text.startsWith(" ")) text = text.slice(1);
    const stackTrace = r.string();
    chain.push({ code, serverName, message: text.trim(), stackTrace, text });
    if (r.u8() !== 1) break;
  }
  let error: ClickHouseError | undefined;
  for (let i = chain.length - 1; i >= 0; i--) {
    const { text, ...fields } = chain[i] as (typeof chain)[number];
    error = new ClickHouseError({ ...fields, cause: error });
    serverMessages.set(error, text);
  }
  return error as ClickHouseError;
}

/** The untrimmed message of each ClickHouseError read from a TCP Exception packet. */
const serverMessages = new WeakMap<ClickHouseError, string>();

/**
 * @internal The message of a TCP error as the server sent it, without the "<name>:" prefix and
 * the one space after it but otherwise untrimmed (the HTTP interface keeps a trailing space, for
 * one); undefined for an error that did not come from a TCP Exception packet.
 */
export function serverMessageOf(e: ClickHouseError): string | undefined {
  return serverMessages.get(e);
}

function readProgress(r: ByteReader, v: number): Progress {
  const readRows = uvarint64(r);
  const readBytes = uvarint64(r);
  const totalRowsToRead = uvarint64(r);
  const totalBytesToRead = v >= REV_TOTAL_BYTES_IN_PROGRESS ? uvarint64(r) : 0n;
  const written = v >= REV_CLIENT_WRITE_INFO;
  const writtenRows = written ? uvarint64(r) : 0n;
  const writtenBytes = written ? uvarint64(r) : 0n;
  const elapsedNs = v >= REV_SERVER_QUERY_TIME_IN_PROGRESS ? uvarint64(r) : 0n;
  return {
    readRows,
    readBytes,
    totalRowsToRead,
    totalBytesToRead,
    writtenRows,
    writtenBytes,
    elapsedNs,
  };
}

function readProfileInfo(r: ByteReader): ProfileInfo {
  // The 54469 rows_before_aggregation fields are above CLIENT_REVISION, so never present.
  return {
    rows: uvarint64(r),
    blocks: uvarint64(r),
    bytes: uvarint64(r),
    appliedLimit: r.u8() !== 0,
    rowsBeforeLimit: uvarint64(r),
    calculatedRowsBeforeLimit: r.u8() !== 0,
  };
}

/**
 * @internal Decodes one server packet. Throws NeedMoreData while incomplete,
 * DecodeError on malformed bytes and ProtocolError on unknown or unsupported packets. On any
 * error `r.offset` is restored.
 */
export function decodeServerMessage(r: ByteReader, ctx: PacketContext): ServerMessage {
  const start = r.offset;
  try {
    return decodePacket(r, ctx);
  } catch (e) {
    r.offset = start;
    throw e;
  }
}

function decodePacket(r: ByteReader, ctx: PacketContext): ServerMessage {
  const v = Math.min(CLIENT_REVISION, ctx.revision);
  const opts: BlockDecodeOptions = {
    blockInfo: true,
    customSerialization: v >= REV_CUSTOM_SERIALIZATION,
  };
  /** Table name (always raw), then the block; framed when compressing unless `raw`. */
  const block = (into: readonly Column<unknown>[] | undefined, raw: boolean): Block => {
    r.string();
    if (ctx.compression && !raw) {
      ctx.regions ??= {};
      return readCompressed(
        r,
        (inner) => decodeBlock(inner, into, opts),
        ctx.maxBlockBytes ?? DEFAULT_MAX_PENDING_BYTES,
        ctx.regions,
      );
    }
    return decodeBlock(r, into, opts);
  };
  const packet = r.uvarint();
  switch (packet) {
    case ServerPacket.Hello:
      return { kind: "hello", info: decodeServerHello(r) };
    case ServerPacket.Data:
      return { kind: "data", block: block(ctx.into, false) };
    case ServerPacket.Totals:
      return { kind: "totals", block: block(undefined, false) };
    case ServerPacket.Extremes:
      return { kind: "extremes", block: block(undefined, false) };
    case ServerPacket.Exception:
      return { kind: "exception", error: readException(r) };
    case ServerPacket.Progress:
      return { kind: "progress", progress: readProgress(r, v) };
    case ServerPacket.Pong:
      return { kind: "pong" };
    case ServerPacket.EndOfStream:
      return { kind: "end" };
    case ServerPacket.ProfileInfo:
      return { kind: "profileInfo", info: readProfileInfo(r) };
    // Log, ProfileEvents and TableColumns are compressed only from revision 54481 on.
    case ServerPacket.Log:
      return { kind: "log", block: block(undefined, true) };
    case ServerPacket.ProfileEvents:
      return { kind: "profileEvents", block: block(undefined, true) };
    case ServerPacket.TableColumns:
      return { kind: "tableColumns", table: r.string(), description: r.string() };
    case ServerPacket.TimezoneUpdate:
      return { kind: "timezone", timezone: r.string() };
    default:
      throw new ProtocolError(`unknown or unsupported server packet ${packet}`);
  }
}
