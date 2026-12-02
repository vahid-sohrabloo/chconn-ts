import { DecodeError, NeedMoreData, UnsupportedTypeError } from "../errors.js";
import { ByteReader, type ByteWriter } from "../internal/bytes.js";
import type { Column } from "./column.js";
import { createColumn } from "./factory.js";
import { StringColumn } from "./string.js";
import { formatType, MAX_TYPE_DEPTH, type TypeArg, type TypeNode } from "./type-parser.js";
import type { VariantValue } from "./variant.js";

// ClickHouse's binary encoding of data types: one tag byte, then the type's parameters.
const SIMPLE = new Map<number, string>([
  [0x00, "Nothing"],
  [0x01, "UInt8"],
  [0x02, "UInt16"],
  [0x03, "UInt32"],
  [0x04, "UInt64"],
  [0x05, "UInt128"],
  [0x06, "UInt256"],
  [0x07, "Int8"],
  [0x08, "Int16"],
  [0x09, "Int32"],
  [0x0a, "Int64"],
  [0x0b, "Int128"],
  [0x0c, "Int256"],
  [0x0d, "Float32"],
  [0x0e, "Float64"],
  [0x0f, "Date"],
  [0x10, "Date32"],
  [0x11, "DateTime"],
  [0x15, "String"],
  [0x1d, "UUID"],
  [0x28, "IPv4"],
  [0x29, "IPv6"],
  [0x2d, "Bool"],
  [0x31, "BFloat16"],
  [0x32, "Time"],
]);
const DECIMAL_BITS = [0x19, 0x1a, 0x1b, 0x1c];
const INTERVAL_KINDS = [
  "Nanosecond",
  "Microsecond",
  "Millisecond",
  "Second",
  "Minute",
  "Hour",
  "Day",
  "Week",
  "Month",
  "Quarter",
  "Year",
];
/** Tags of the types a shared value cannot be read as. */
const UNSUPPORTED = new Map<number, string>([
  [0x21, "Set"],
  [0x24, "Function"],
  [0x25, "AggregateFunction"],
  [0x2e, "SimpleAggregateFunction"],
]);
/** The geo types that are Arrays, each of the one before it. */
const GEO_ARRAYS: Record<string, string> = {
  Ring: "Point",
  LineString: "Point",
  MultiLineString: "LineString",
  Polygon: "Ring",
  MultiPolygon: "Polygon",
};

const node = (name: string, args: TypeArg[] = []): TypeNode => ({ name, args });
const typeArg = (n: TypeNode): TypeArg => ({ kind: "type", node: n });

const setting = (name: string, value: number): TypeArg => ({ kind: "setting", name, value });

/** The parameters of a binary-encoded JSON type, written as the server names the type. */
function readJsonType(r: ByteReader, depth: number): TypeNode {
  r.u8(); // serialization version
  const maxPaths = r.uvarint();
  const maxTypes = r.u8();
  const args: TypeArg[] = [];
  // The server's defaults (1024 paths, 32 types) are left out of the name.
  if (maxTypes !== 32) args.push(setting("max_dynamic_types", maxTypes));
  if (maxPaths !== 1024) args.push(setting("max_dynamic_paths", maxPaths));
  for (let n = r.uvarint(); n > 0; n--) {
    const name = r.string();
    args.push({ kind: "named", name, node: readType(r, depth + 1) });
  }
  for (let n = r.uvarint(); n > 0; n--)
    args.push({ kind: "skip", regexp: false, value: r.string() });
  for (let n = r.uvarint(); n > 0; n--)
    args.push({ kind: "skip", regexp: true, value: r.string() });
  return node("JSON", args);
}

/** Reads one binary-encoded data type. */
function readType(r: ByteReader, depth: number): TypeNode {
  if (depth > MAX_TYPE_DEPTH) throw new DecodeError(`type nesting deeper than ${MAX_TYPE_DEPTH}`);
  const tag = r.u8();
  const simple = SIMPLE.get(tag);
  if (simple !== undefined) return node(simple);
  const unsupported = UNSUPPORTED.get(tag);
  if (unsupported !== undefined) throw new UnsupportedTypeError(unsupported);
  const inner = (): TypeArg => typeArg(readType(r, depth + 1));
  const decimal = DECIMAL_BITS.indexOf(tag);
  if (decimal >= 0) {
    const precision = r.u8();
    const scale = r.u8();
    return node("Decimal", [
      { kind: "number", value: precision },
      { kind: "number", value: scale },
    ]);
  }
  switch (tag) {
    case 0x12:
      return node("DateTime", [{ kind: "string", value: r.string() }]);
    case 0x13:
      return node("DateTime64", [{ kind: "number", value: r.u8() }]);
    case 0x14: {
      const precision = r.u8();
      return node("DateTime64", [
        { kind: "number", value: precision },
        { kind: "string", value: r.string() },
      ]);
    }
    case 0x16:
      return node("FixedString", [{ kind: "number", value: r.uvarint() }]);
    case 0x17:
    case 0x18: {
      const n = r.uvarint();
      const args: TypeArg[] = [];
      for (let i = 0; i < n; i++) {
        const name = r.string();
        const value = tag === 0x17 ? (r.u8() << 24) >> 24 : (r.u16() << 16) >> 16;
        args.push({ kind: "enum", name, value });
      }
      return node(tag === 0x17 ? "Enum8" : "Enum16", args);
    }
    case 0x1e:
      return node("Array", [inner()]);
    case 0x1f:
    case 0x2a: {
      const args: TypeArg[] = [];
      for (let i = r.uvarint(); i > 0; i--) args.push(inner());
      return node(tag === 0x1f ? "Tuple" : "Variant", args);
    }
    case 0x20:
    case 0x2f: {
      const args: TypeArg[] = [];
      for (let i = r.uvarint(); i > 0; i--) {
        const name = r.string();
        args.push({ kind: "named", name, node: readType(r, depth + 1) });
      }
      return node(tag === 0x20 ? "Tuple" : "Nested", args);
    }
    case 0x22: {
      const kind = INTERVAL_KINDS[r.u8()];
      if (kind === undefined) throw new DecodeError("invalid binary Interval kind");
      return node(`Interval${kind}`);
    }
    case 0x23:
      return node("Nullable", [inner()]);
    case 0x26:
      return node("LowCardinality", [inner()]);
    case 0x27:
      return node("Map", [inner(), inner()]);
    case 0x2c:
      return node(r.string());
    case 0x34:
      return node("Time64", [{ kind: "number", value: r.u8() }]);
    case 0x2b: {
      const maxTypes = r.u8();
      return node("Dynamic", maxTypes === 32 ? [] : [setting("max_types", maxTypes)]);
    }
    case 0x30:
      return readJsonType(r, depth);
  }
  throw new UnsupportedTypeError(`binary type 0x${tag.toString(16).padStart(2, "0")}`);
}

/** Columns that read one scalar value, by type; emptied once it holds SCRATCH_MAX types. */
const scratch = new Map<string, Column<unknown>>();
const SCRATCH_MAX = 64;

/** @internal The number of cached scratch columns, for tests. */
export const sharedScratchSize = (): number => scratch.size;

const setOwn = (obj: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** @internal Sets `value` at a dotted `path` of `obj`, making the objects on the way. */
export function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i] as string;
    let next = Object.hasOwn(cur, k) ? cur[k] : undefined;
    if (!isPlainObject(next)) {
      next = {};
      setOwn(cur, k, next);
    }
    cur = next as Record<string, unknown>;
  }
  setOwn(cur, parts[parts.length - 1] as string, value);
}

/** A Variant or Dynamic value without its type: JSON objects hold bare values. */
const bare = (v: unknown): unknown => (v === null ? null : (v as VariantValue).value);

const argNode = (a: TypeArg | undefined): TypeNode => {
  if (a?.kind === "type" || a?.kind === "named") return a.node;
  throw new DecodeError("invalid binary type");
};

/** @internal A JSON value read exactly: typed path values, and the other paths with their types. */
export class JsonPaths {
  constructor(
    readonly typed: Map<string, unknown>,
    readonly dynamic: Map<string, VariantValue>,
  ) {}
}

/**
 * Reads one value of type `t` in ClickHouse's binary (RowBinary) encoding. `exact`: as its column
 * appends it back unchanged (JSON as JsonPaths); RangeError where it cannot (a DateTime64 finer than
 * milliseconds, a string that is not valid UTF-8).
 */
function readValue(t: TypeNode, r: ByteReader, exact: boolean): unknown {
  const { name, args } = t;
  const geo = GEO_ARRAYS[name];
  if (geo !== undefined) return readArray(node(geo), r, exact);
  switch (name) {
    case "Nothing":
      return null;
    case "Nullable":
      return r.u8() !== 0 ? null : readValue(argNode(args[0]), r, exact);
    case "LowCardinality":
      return readValue(argNode(args[0]), r, exact);
    case "Array":
      return readArray(argNode(args[0]), r, exact);
    case "Nested":
      return readArray(node("Tuple", args), r, exact);
    case "Point":
      return [readValue(node("Float64"), r, exact), readValue(node("Float64"), r, exact)];
    case "Tuple": {
      if (args.length === 0 || args[0]?.kind !== "named")
        return args.map((a) => readValue(argNode(a), r, exact));
      const out: Record<string, unknown> = {};
      for (const a of args) {
        Object.defineProperty(out, (a as { name: string }).name, {
          value: readValue(argNode(a), r, exact),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    case "Map": {
      const out = new Map<unknown, unknown>();
      for (let i = r.uvarint(); i > 0; i--) {
        const k = readValue(argNode(args[0]), r, exact);
        out.set(k, readValue(argNode(args[1]), r, exact));
      }
      return out;
    }
    case "Dynamic":
      return readShared(r, exact);
    case "JSON": {
      const typed = new Map<string, TypeNode>();
      for (const a of args) if (a.kind === "named") typed.set(a.name, a.node);
      if (exact) {
        const paths = new JsonPaths(new Map(), new Map());
        for (let n = r.uvarint(); n > 0; n--) {
          const path = r.string();
          const tn = typed.get(path);
          if (tn !== undefined) paths.typed.set(path, readValue(tn, r, true));
          else {
            const v = readShared(r, true);
            if (v !== null) paths.dynamic.set(path, v);
          }
        }
        return paths;
      }
      const out: Record<string, unknown> = {};
      for (let n = r.uvarint(); n > 0; n--) {
        const path = r.string();
        const tn = typed.get(path);
        const v =
          tn === undefined
            ? readShared(r, false)?.value
            : tn.name === "Variant" || tn.name === "Dynamic"
              ? bare(readValue(tn, r, false))
              : readValue(tn, r, false);
        if (v !== null && v !== undefined) setPath(out, path, v);
      }
      return out;
    }
    case "Variant": {
      const d = r.u8();
      if (d === 255) return null;
      const v = argNode(args[d]);
      return { type: formatType(v), value: readValue(v, r, exact) } satisfies VariantValue;
    }
  }
  // Every other supported type is a single value laid out as one row of its Native column.
  const type = formatType(t);
  if (exact && name === "DateTime64") {
    const p = args[0];
    if (p?.kind === "number" && p.value > 3) {
      throw new RangeError(`a shared ${type} value is not read to its full precision`);
    }
  }
  let col = scratch.get(type);
  if (col === undefined) {
    if (scratch.size >= SCRATCH_MAX) scratch.clear();
    col = createColumn(type);
    scratch.set(type, col);
  }
  col.decode(r, 1);
  let value = col.at(0);
  if (value instanceof Uint8Array) value = value.slice();
  col.reset();
  if (exact && typeof value === "string" && value.includes("\uFFFD")) {
    throw new RangeError(`a shared ${type} value may not be valid UTF-8`);
  }
  return value;
}

function readArray(inner: TypeNode, r: ByteReader, exact: boolean): unknown[] {
  const out: unknown[] = [];
  for (let i = r.uvarint(); i > 0; i--) out.push(readValue(inner, r, exact));
  return out;
}

/**
 * @internal A value as Dynamic and JSON store it outside their columns (the shared variant, JSON
 * shared data): the binary-encoded type, then the value in binary encoding. Null for NULL.
 * UnsupportedTypeError for a type this driver cannot read.
 */
export function decodeSharedValue(b: Uint8Array): VariantValue | null {
  if (b.length === 0) return null;
  return truncated(() => readShared(new ByteReader(b), false));
}

/**
 * @internal A shared value (see decodeSharedValue) as a one-row column of its type, or null for
 * NULL. RangeError where that column would not hold exactly the value the server holds.
 */
export function sharedValueColumn(b: Uint8Array): Column<unknown> | null {
  if (b.length === 0) return null;
  return truncated(() => {
    const r = new ByteReader(b);
    const t = readType(r, 1);
    if (t.name === "Nothing") return null;
    const col = createColumn(formatType(t));
    col.append(readValue(t, r, true));
    return col;
  });
}

function truncated<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    if (e instanceof NeedMoreData) throw new DecodeError("truncated shared variant value");
    throw e;
  }
}

/** A binary-encoded type, then a value of it; null for Nothing (NULL). */
function readShared(r: ByteReader, exact: boolean): VariantValue | null {
  const t = readType(r, 1);
  if (t.name === "Nothing") return null;
  return { type: formatType(t), value: readValue(t, r, exact) };
}

/**
 * The SharedVariant of a Dynamic column: values of the types beyond its max_types, each a
 * String of `decodeSharedValue` bytes. Read only.
 */
export class SharedVariantColumn implements Column<VariantValue | null> {
  readonly type = "SharedVariant";
  readonly inner = new StringColumn();

  get length(): number {
    return this.inner.length;
  }

  at(i: number): VariantValue | null {
    return decodeSharedValue(this.inner.bytesAt(i));
  }

  append(_value: VariantValue | null): void {
    throw new RangeError("SharedVariant values cannot be appended");
  }

  /** @internal */
  appendDefault(): void {
    this.inner.appendDefault();
  }

  /** @internal */
  truncate(length: number): void {
    this.inner.truncate(length);
  }

  reset(): void {
    this.inner.reset();
  }

  /** @internal */
  readPrefix(_r: ByteReader): void {}

  /** @internal */
  writePrefix(_w: ByteWriter): void {}

  /** @internal */
  decode(r: ByteReader, rows: number): void {
    this.inner.decode(r, rows);
  }

  /** @internal */
  encode(w: ByteWriter): void {
    this.inner.encode(w);
  }
}
