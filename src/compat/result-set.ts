/// <reference types="node" />
import { Buffer } from "node:buffer";
import { pipeline, type Readable, Transform } from "node:stream";
import type { Block } from "../format/block.js";
import { MAX_STRING_LENGTH } from "../transport/env.js";
import type { JSONHandling } from "./config.js";
import {
  type DataFormat,
  isJsonFormat,
  isSingleDocument,
  type RawDataFormat,
  type RecordsJSONFormat,
  type SingleDocumentJSONFormat,
  type StreamableDataFormat,
  type StreamableJSONDataFormat,
  validateStreamFormat,
} from "./formats.js";
import {
  createJsonDocument,
  createJsonRenderer,
  createLineRows,
  type JsonDocumentEnd,
  type JsonFormat,
  type LineFormat,
  type LineRows,
} from "./render/formats.js";
import type { JsonOutputDefaults } from "./render/json-text.js";

/**
 * A TCP result, as the TCP transport passes it. The ResultSet's stream is then an objectMode
 * stream of its Native data blocks: `text()` renders them as the server prints `format`;
 * `json()` and `stream()` build the values that text parses to, without the text. A client with
 * a `json.parse` of its own (compared by identity with `JSON.parse`) and a result without
 * columns get the text instead.
 */
export interface NativeBody {
  format: JsonFormat;
  columns: readonly { name: string; type: string }[];
  defaults: JsonOutputDefaults;
  /** What the end of the document reports; called once the blocks have ended. */
  end(): JsonDocumentEnd;
}

/** Response headers: lower-case names, as Node's `IncomingHttpHeaders`. */
export type ResponseHeaders = Record<string, string | string[] | undefined>;

/** The document of the `JSON` formats, as the server writes it. */
export interface ResponseJSON<T = unknown> {
  data: Array<T>;
  query_id?: string;
  totals?: T;
  extremes?: Record<string, unknown>;
  meta?: Array<{ name: string; type: string }>;
  statistics?: { elapsed: number; rows_read: number; bytes_read: number };
  rows?: number;
  rows_before_limit_at_least?: number;
}

/** `JSONEachRowWithProgress` progress; the counters are strings. */
export interface ClickHouseProgress {
  read_rows: string;
  read_bytes: string;
  elapsed_ns: string;
  total_rows_to_read?: string;
}
export interface ProgressRow {
  progress: ClickHouseProgress;
}
/** The other `JSONEachRowWithProgress` events. */
export type SpecialEventRow<T> =
  | { meta: Array<{ name: string; type: string }> }
  | { totals: T }
  | { min: T }
  | { max: T }
  | { rows_before_limit_at_least: number | string }
  | { rows_before_aggregation: number | string }
  | { exception: string };
export type RowOrProgress<T> = { row: T } | ProgressRow | SpecialEventRow<T>;

/** For `JSONEachRowWithProgress`: whether `row` is a progress row. */
export function isProgressRow(row: unknown): row is ProgressRow {
  return isOnly(row, "progress");
}

/** For `JSONEachRowWithProgress`: whether `row` is a row of data. */
export function isRow<T>(row: unknown): row is { row: T } {
  return isOnly(row, "row");
}

/** For `JSONEachRowWithProgress`: whether `row` holds an exception. */
export function isException(row: unknown): row is { exception: string } {
  return isOnly(row, "exception");
}

/** `value` is an object whose one key is `key`, as the official guards test. */
function isOnly(value: unknown, key: string): boolean {
  return (
    value !== null && typeof value === "object" && key in value && Object.keys(value).length === 1
  );
}

/** What a result set offers, as @clickhouse/client's `BaseResultSet`. */
export interface BaseResultSet<Stream, Format extends DataFormat | unknown> {
  /** The whole result as text. */
  text(): Promise<string>;
  /** The whole result, parsed; JSON formats only. */
  json<T = unknown>(): Promise<ResultJSONType<T, Format>>;
  /** The result as a stream of rows; streamable formats only. */
  stream(): ResultStream<Format, Stream>;
  /** Closes the underlying stream. */
  close(): void;
  /** The query ID. */
  query_id: string;
  /** The response headers. */
  response_headers: ResponseHeaders;
}

/** What `stream()` returns for a format: never for the formats it refuses. */
export type ResultStream<
  Format extends DataFormat | unknown,
  Stream,
> = Format extends StreamableDataFormat
  ? Stream
  : Format extends SingleDocumentJSONFormat
    ? never
    : Format extends RecordsJSONFormat
      ? never
      : Stream;

/** What `json()` resolves with for a format. */
export type ResultJSONType<T, F extends DataFormat | unknown> = F extends "JSONEachRowWithProgress"
  ? RowOrProgress<T>[]
  : F extends StreamableJSONDataFormat
    ? T[]
    : F extends SingleDocumentJSONFormat
      ? ResponseJSON<T>
      : F extends RecordsJSONFormat
        ? Record<string, T>
        : F extends RawDataFormat
          ? never
          : T[] | Record<string, T> | ResponseJSON<T>;

/** What `Row.json()` returns for a format. */
export type RowJSONType<T, F extends DataFormat | unknown> = F extends "JSONEachRowWithProgress"
  ? RowOrProgress<T>
  : F extends StreamableJSONDataFormat
    ? T
    : F extends RawDataFormat | SingleDocumentJSONFormat | RecordsJSONFormat
      ? never
      : T;

/** One line of a streamed result. */
export interface Row<JSONType = unknown, Format extends DataFormat | unknown = unknown> {
  /** The line, without its newline. */
  text: string;
  /**
   * The line parsed with the client's `json.parse`, or over TCP the value it parses to, built
   * from the block; may be called more than once.
   */
  json<T = JSONType>(): RowJSONType<T, Format>;
}

/** A Node `Readable` typed for its `data` events and async iteration. */
export type StreamReadable<T> = Omit<Readable, "on"> & {
  [Symbol.asyncIterator](): AsyncIterator<T>;
  on(event: "data", listener: (chunk: T) => void): Readable;
  on(
    event: "close" | "drain" | "end" | "finish" | "pause" | "readable" | "resume" | "unpipe",
    listener: () => void,
  ): Readable;
  on(event: "error", listener: (err: Error) => void): Readable;
  on(event: "pipe", listener: (src: Readable) => void): Readable;
  on(event: string | symbol, listener: (...args: unknown[]) => void): Readable;
};

const NEWLINE = 0x0a;
const utf8 = new TextEncoder();
const CONSUMED = "Stream has been already consumed";
const CLOSED = "ResultSet has been closed";

/**
 * A query's result, as @clickhouse/client's `ResultSet`: read once, with `text()`, `json()` or
 * `stream()`. Until it is read to the end, closed or fails, it holds its pooled connection, as
 * the official client holds its socket.
 */
export class ResultSet<Format extends DataFormat | unknown>
  implements BaseResultSet<StreamReadable<Row<unknown, Format>[]>, Format>, Disposable
{
  readonly response_headers: ResponseHeaders = {};
  readonly query_id: string;
  readonly #stream: Readable;
  readonly #format: Format;
  readonly #logError: (error: Error) => void;
  readonly #json: JSONHandling;
  readonly #native: NativeBody | undefined;
  #consumed = false;

  /**
   * `stream`: the response body, a byte stream that has not been read, or with `native` the
   * blocks of a TCP result.
   */
  constructor(
    stream: Readable,
    format: Format,
    query_id: string,
    log_error?: (error: Error) => void,
    response_headers?: ResponseHeaders,
    jsonHandling?: Partial<JSONHandling>,
    native?: NativeBody,
  ) {
    this.#stream = stream;
    this.#native = native;
    this.#format = format;
    this.query_id = query_id;
    this.#logError = log_error ?? ((err) => console.error(err));
    this.#json = { parse: JSON.parse, stringify: JSON.stringify, ...jsonHandling };
    if (response_headers !== undefined) this.response_headers = Object.freeze(response_headers);
  }

  /** The whole body as UTF-8 text, for any format. */
  async text(): Promise<string> {
    return textOf(this.#body());
  }

  /**
   * The result parsed with the client's `json.parse` (over TCP, built as it would parse): an array
   * of rows for the line formats, the server's document for the others. Throws `Cannot decode <format> as JSON` for other formats.
   */
  async json<T>(): Promise<ResultJSONType<T, Format>> {
    if (isJsonFormat(this.#format) && !isSingleDocument(this.#format)) {
      validateStreamFormat(this.#format);
      const out: unknown[] = [];
      const batches = this.#builds()
        ? this.#blockRows((rows, i) => rows.value(i))
        : this.#lines(this.#json.parse, true);
      for await (const values of batches as AsyncIterable<unknown[]>) {
        for (const value of values) out.push(value);
      }
      return out as ResultJSONType<T, Format>;
    }
    if (isSingleDocument(this.#format)) {
      if (this.#builds()) return (await this.#document()) as ResultJSONType<T, Format>;
      return this.#json.parse(await textOf(this.#body()));
    }
    throw new Error(`Cannot decode ${String(this.#format)} as JSON`);
  }

  /**
   * An objectMode `Readable` of `Row[]` batches, one per body chunk that ends a row (over TCP, one
   * per block with rows); a last line with no newline is not emitted. Only for the streamable
   * formats.
   */
  stream<T>(): ResultStream<Format, StreamReadable<Row<T, Format>[]>> {
    validateStreamFormat(this.#format);
    if (this.#builds()) {
      return this.#blockRows((rows, i) => new BlockRow(rows, i)) as unknown as ResultStream<
        Format,
        StreamReadable<Row<T, Format>[]>
      >;
    }
    const parse = this.#json.parse;
    // A method, so `json.name` is "json" as the official client's. The build keeps function names
    // (tsup `keepNames`) with an `Object.defineProperty` per named closure created, here one per
    // row, but a method's name is its own: it adds none.
    return this.#lines(
      (text): Row => ({
        text,
        json<J>() {
          return parse<J>(text) as never;
        },
      }),
      false,
    ) as unknown as ResultStream<Format, StreamReadable<Row<T, Format>[]>>;
  }

  /**
   * The body's lines as `each(line)`, in one batch per body chunk that ends a line, each decoded
   * as the official client decodes it (`Buffer#toString`: a byte order mark is kept). A line's
   * string is a copy of its bytes. `bulk` decodes a chunk's lines with one call: faster, but each
   * line is then a slice of the chunk's string and keeps all of it alive, so only for lines that
   * do not reach the user.
   */
  #lines<R>(each: (text: string) => R, bulk: boolean): Readable {
    const pending: Buffer[] = [];
    const toRows = new Transform({
      objectMode: true,
      autoDestroy: true,
      transform(bytes: Uint8Array, _encoding, callback) {
        const chunk = Buffer.isBuffer(bytes)
          ? bytes
          : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const first = chunk.indexOf(NEWLINE);
        if (first === -1) {
          pending.push(chunk);
          callback();
          return;
        }
        // The line the previous chunks started, then every other complete line of this chunk.
        // A newline byte ends any UTF-8 sequence, so one decode of the lines decodes each line
        // as a decode of its own would.
        let head = chunk.subarray(0, first);
        if (pending.length > 0) {
          pending.push(head);
          head = Buffer.concat(pending);
          pending.length = 0;
        }
        const rows: R[] = [each(head.toString())];
        const end = chunk.lastIndexOf(NEWLINE);
        if (bulk) {
          if (end > first) {
            for (const line of chunk.toString("utf8", first + 1, end).split("\n")) {
              rows.push(each(line));
            }
          }
        } else {
          for (let at = first + 1; at <= end; ) {
            const idx = chunk.indexOf(NEWLINE, at);
            rows.push(each(chunk.toString("utf8", at, idx)));
            at = idx + 1;
          }
        }
        pending.push(chunk.subarray(end + 1));
        this.push(rows);
        callback();
      },
    });
    const logError = this.#logError;
    return pipeline(this.#body(), toRows, (err) => {
      if (err && err.name !== "AbortError" && err.message !== CLOSED) logError(err);
    });
  }

  /**
   * Whether `json()` and `stream()` build values from a TCP result's blocks: for a result with
   * columns, parsed with `JSON.parse`, whose result the built values equal.
   */
  #builds(): boolean {
    const native = this.#native;
    return native !== undefined && native.columns.length > 0 && this.#json.parse === JSON.parse;
  }

  /** A TCP result's line rows as `each(rows, i)`, in one batch per block with rows, as `#lines`. */
  #blockRows<R>(each: (rows: LineRows, i: number) => R): Readable {
    const native = this.#native as NativeBody;
    const lines = createLineRows(native.format as LineFormat, native.columns, native.defaults);
    const toRows = new Transform({
      objectMode: true,
      autoDestroy: true,
      transform(block: Block, _encoding, callback) {
        if (block.rows === 0) {
          callback();
          return;
        }
        try {
          const rows = lines(block);
          const out: R[] = [];
          for (let i = 0; i < block.rows; i++) out.push(each(rows, i));
          this.push(out);
        } catch (e) {
          callback(e as Error);
          return;
        }
        callback();
      },
    });
    const logError = this.#logError;
    return pipeline(this.#consume(), toRows, (err) => {
      if (err && err.name !== "AbortError" && err.message !== CLOSED) logError(err);
    });
  }

  /** A TCP result's whole document (JSON, JSONCompact, JSONObjectEachRow) as `JSON.parse` gives it. */
  async #document(): Promise<unknown> {
    const native = this.#native as NativeBody;
    const doc = createJsonDocument(
      native.format as "JSON" | "JSONCompact" | "JSONObjectEachRow",
      native.columns,
      native.defaults,
    );
    for await (const block of this.#consume()) doc.rows(block as Block);
    return doc.end(native.end());
  }

  /**
   * The body as bytes: the response body, or a TCP result's blocks rendered as the server's text,
   * one chunk per block that adds text (none for a result without columns).
   */
  #body(): Readable {
    const blocks = this.#consume();
    const native = this.#native;
    if (native === undefined) return blocks;
    const r =
      native.columns.length === 0
        ? undefined
        : createJsonRenderer(native.format, native.columns, native.defaults);
    let text = r?.begin() ?? "";
    const toBytes = new Transform({
      writableObjectMode: true,
      transform(block: Block, _encoding, callback) {
        try {
          text += r?.rows(block) ?? "";
        } catch (e) {
          callback(e as Error);
          return;
        }
        if (text !== "") {
          this.push(utf8.encode(text));
          text = "";
        }
        callback();
      },
      flush(callback) {
        try {
          text += r?.end(native.end()) ?? "";
        } catch (e) {
          callback(e as Error);
          return;
        }
        if (text !== "") this.push(utf8.encode(text));
        callback();
      },
    });
    // Errors reach the reader through toBytes.
    return pipeline(blocks, toBytes, () => {});
  }

  /**
   * Destroys the body with `Error('ResultSet has been closed')`, which a reader gets, and frees
   * the connection. Idempotent.
   */
  close(): void {
    if (!this.#stream.destroyed) {
      this.#stream.on("error", () => {});
      this.#stream.destroy(new Error(CLOSED));
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #consume(): Readable {
    if (this.#consumed) throw new Error(CONSUMED);
    this.#consumed = true;
    return this.#stream;
  }
}

/**
 * A row `stream()` builds from a TCP block. `text` renders its line when read: a getter on the
 * prototype, as an own accessor makes every row a slow object, so unlike the official rows'
 * `text` it is not an own property (`Object.keys`, spread and `JSON.stringify` leave it out).
 * Assigning it replaces it. `json()` builds a new value each call, and needs no `this`. A kept
 * row keeps its block alive.
 */
class BlockRow implements Row {
  readonly #rows: LineRows;
  readonly #i: number;
  /** An assigned text, once `set` (which may be any value, `undefined` included). */
  #text: string | undefined;
  #set = false;

  readonly json: <J>() => J;

  constructor(rows: LineRows, i: number) {
    this.#rows = rows;
    this.#i = i;
    // A method, so `json.name` is "json" with no name the build would set per row (see stream()).
    this.json = {
      json<J>(): J {
        return rows.value(i) as J;
      },
    }.json;
  }

  get text(): string {
    return this.#set ? (this.#text as string) : this.#rows.text(this.#i);
  }

  set text(value: string) {
    this.#text = value;
    this.#set = true;
  }
}

/** The official `getAsText`. */
async function textOf(stream: Readable): Promise<string> {
  try {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of stream) text += decoder.decode(chunk as Uint8Array, { stream: true });
    return text + decoder.decode();
  } catch (err) {
    if (
      err instanceof RangeError &&
      (err.message.includes("Invalid string length") || err.message.includes("Out of memory"))
    ) {
      throw new Error(
        `The response length exceeds the maximum allowed size of a string: ${MAX_STRING_LENGTH} characters.`,
        { cause: err },
      );
    }
    throw err;
  }
}
