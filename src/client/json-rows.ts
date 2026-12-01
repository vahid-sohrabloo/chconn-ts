import type { Column } from "../columns/column.js";

/**
 * The rows of a JSONEachRow insert: objects (an array or any Iterable, or an AsyncIterable, which
 * only the HTTP transport takes), or NDJSON text, one JSON object per line, sent as is. A `Date`
 * is written as its ISO string, which relies on the server's `date_time_input_format=best_effort`
 * (the 26.8 default); with `basic`, pass strings in the form the server expects.
 */
export type JsonRows = Iterable<object> | AsyncIterable<object> | string;

/**
 * The data of `insert(sql, { format: 'JSONEachRow', values })`: the server parses the JSON and
 * converts it to the table's column types. Each object is written as one line of compact JSON:
 * `bigint` as a number literal (any size, no precision lost), `Date` as its ISO string, fields
 * holding `undefined` left out. Values JSON cannot carry exactly (`Map`, `Set`, typed arrays,
 * class instances, functions, symbols, `NaN`, `Infinity`, `undefined` in an array, a circular
 * reference) reject with RangeError naming the path, such as `values[3].tags[0]`. A `toJSON`
 * method is not called (an object with one is still checked as above).
 *
 * Passed inline, `{ format: 'JSONEachRow', values }` type-checks as is. An object built
 * beforehand needs `as const` or a `JsonEachRowInsert` annotation, or `format` widens to `string`
 * and no `insert` overload matches.
 */
export interface JsonEachRowInsert {
  format: "JSONEachRow";
  values: JsonRows;
}

/** @internal Bytes per chunk of a serialized JSON body (the last chunk may be shorter). */
export const JSON_CHUNK_SIZE = 64 * 1024;

/**
 * @internal `data` as a JSONEachRow insert, or undefined for a columns record. A columns record
 * maps names to Column objects, so a string `format` can only be the JSON form: a column named
 * `format` is never mistaken for it.
 */
export function jsonInsert(
  data: Record<string, Column<unknown>> | JsonEachRowInsert,
): JsonEachRowInsert | undefined {
  const { format, values } = data as { format?: unknown; values?: unknown };
  if (typeof format !== "string") return undefined;
  if (format !== "JSONEachRow") {
    throw new RangeError(`insert() takes columns or format JSONEachRow, not ${format}`);
  }
  if (
    typeof values !== "string" &&
    !(typeof values === "object" && values !== null && (iterable(values) || asyncIterable(values)))
  ) {
    throw new RangeError(
      "JSONEachRow values must be an Iterable or AsyncIterable of objects, or a string",
    );
  }
  return data as JsonEachRowInsert;
}

/** @internal True for an AsyncIterable (checked before Iterable). */
export function asyncIterable(v: object): v is AsyncIterable<unknown> {
  return Symbol.asyncIterator in v;
}

function iterable(v: object): v is Iterable<unknown> {
  return Symbol.iterator in v;
}

/**
 * @internal The values as a JSONEachRow body, in UTF-8 chunks of JSON_CHUNK_SIZE bytes. Rows are
 * read only as the chunks are pulled: an AsyncIterable is never buffered whole. A string is sent
 * unchanged.
 */
export async function* serializeJsonRows(values: JsonRows): AsyncGenerator<Uint8Array, void> {
  if (typeof values !== "string" && asyncIterable(values)) {
    const out = new Chunker();
    let index = 0;
    for await (const row of values) yield* out.write(rowJson(row, index++));
    yield* out.end();
    return;
  }
  yield* jsonChunks(values);
}

/** The values of an in-memory body as chunks. */
function* jsonChunks(values: Iterable<object> | string): Generator<Uint8Array, void> {
  const out = new Chunker();
  if (typeof values === "string") {
    // In windows, so a long string is never sliced from each chunk's start to its end.
    for (let at = 0; at < values.length; ) {
      let end = Math.min(at + JSON_CHUNK_SIZE, values.length);
      if (end < values.length && isHighSurrogate(values.charCodeAt(end - 1))) end--;
      yield* out.write(values.slice(at, end));
      at = end;
    }
  } else {
    let index = 0;
    for (const row of values) yield* out.write(rowJson(row, index++));
  }
  yield* out.end();
}

/** @internal The rows as one string: the JSONEachRow body of an in-memory insert. */
export function jsonRowsText(values: Iterable<object> | string): string {
  if (typeof values === "string") return values;
  let text = "";
  let index = 0;
  for (const row of values) text += rowJson(row, index++);
  return text;
}

const encoder = new TextEncoder();

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;

/** Encodes strings into chunks of exactly JSON_CHUNK_SIZE bytes (a character may straddle two). */
class Chunker {
  private buf = new Uint8Array(JSON_CHUNK_SIZE);
  private at = 0;

  *write(s: string): Generator<Uint8Array, void> {
    let rest = s;
    for (;;) {
      const { read, written } = encoder.encodeInto(rest, this.buf.subarray(this.at));
      this.at += written;
      if (read === rest.length) return;
      // The next character does not fit whole: split its bytes over this chunk and the next.
      const len = isHighSurrogate(rest.charCodeAt(read)) ? 2 : 1;
      const bytes = encoder.encode(rest.slice(read, read + len));
      const room = JSON_CHUNK_SIZE - this.at;
      this.buf.set(bytes.subarray(0, room), this.at);
      this.at = JSON_CHUNK_SIZE;
      yield this.take();
      this.buf.set(bytes.subarray(room));
      this.at = bytes.length - room;
      rest = rest.slice(read + len);
    }
  }

  *end(): Generator<Uint8Array, void> {
    if (this.at > 0) yield this.buf.subarray(0, this.at);
    this.at = 0;
  }

  /** The full chunk; a new buffer takes its place (the request may still hold this one). */
  private take(): Uint8Array {
    const full = this.buf;
    this.buf = new Uint8Array(JSON_CHUNK_SIZE);
    this.at = 0;
    return full;
  }
}

/** Where a value is: `values[3].tags[0]`. */
type Path = (string | number)[];

function pathText(path: Path): string {
  let s = "values";
  for (const p of path) {
    s +=
      typeof p === "number"
        ? `[${p}]`
        : /^[A-Za-z_$][\w$]*$/.test(p)
          ? `.${p}`
          : `[${JSON.stringify(p)}]`;
  }
  return s;
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (typeof v !== "object") return typeof v;
  if (Array.isArray(v)) return "an array";
  const name = (v as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === "string" && name !== "" ? `a ${name}` : "an object";
}

function plainObject(v: object): boolean {
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** One row as a line of compact JSON. */
function rowJson(row: unknown, index: number): string {
  if (typeof row !== "object" || row === null || !plainObject(row)) {
    throw new RangeError(
      `${pathText([index])}: a JSONEachRow row must be a plain object, not ${describe(row)}`,
    );
  }
  return `${valueJson(row, [index], [])}\n`;
}

function valueJson(v: unknown, path: Path, parents: object[]): string {
  switch (typeof v) {
    case "string":
      return JSON.stringify(v);
    case "boolean":
      return v ? "true" : "false";
    case "bigint":
      return v.toString();
    case "number":
      if (!Number.isFinite(v)) throw new RangeError(`${pathText(path)}: JSON has no ${v}`);
      return JSON.stringify(v);
    case "object":
      break;
    default:
      throw new RangeError(`${pathText(path)}: JSON has no ${typeof v} value`);
  }
  if (v === null) return "null";
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new RangeError(`${pathText(path)}: invalid Date`);
    return `"${v.toISOString()}"`;
  }
  if (parents.includes(v)) throw new RangeError(`${pathText(path)}: circular reference`);
  parents.push(v);
  let out: string;
  if (Array.isArray(v)) {
    out = "[";
    for (let i = 0; i < v.length; i++) {
      path.push(i);
      out += `${i === 0 ? "" : ","}${valueJson(v[i], path, parents)}`;
      path.pop();
    }
    out += "]";
  } else if (plainObject(v)) {
    out = "{";
    let first = true;
    for (const key of Object.keys(v)) {
      const field = (v as Record<string, unknown>)[key];
      if (field === undefined) continue;
      path.push(key);
      out += `${first ? "" : ","}${JSON.stringify(key)}:${valueJson(field, path, parents)}`;
      path.pop();
      first = false;
    }
    out += "}";
  } else {
    throw new RangeError(
      `${pathText(path)}: ${describe(v)} is not a plain object, array, Date or primitive`,
    );
  }
  parents.pop();
  return out;
}
