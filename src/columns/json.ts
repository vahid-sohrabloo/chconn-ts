import { DecodeError } from "../errors.js";
import type { ByteReader, ByteWriter } from "../internal/bytes.js";
import type { Column } from "./column.js";
import { DynamicColumn } from "./dynamic.js";
import { MapColumn } from "./map.js";
import { NullableColumn } from "./nullable.js";
import { decodeSharedValue } from "./shared-variant.js";
import { StringColumn } from "./string.js";
import { quote, quoteIdent, quoteJsonPath } from "./type-parser.js";
import type { VariantValue } from "./variant.js";

// JSON serialization versions: V1 also writes a max dynamic paths count, V2 does not. The string
// (output_format_native_write_json_as_string), flattened and V3 ones are not read.
const V1 = 0n;
const STRING = 1n;
const V2 = 2n;
const FLATTENED = 3n;

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

/** JSON type parameters other than the typed paths. */
export interface JsonParams {
  maxDynamicPaths?: number;
  maxDynamicTypes?: number;
  /** `SKIP path` paths. */
  skip?: string[];
  /** `SKIP REGEXP` patterns. */
  skipRegexp?: string[];
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Sets `value` at a dotted `path` of `obj`, making the objects on the way. */
function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * The type and value a JSON leaf is written as in a dynamic path: string → String,
 * boolean → Bool, integer number → Int64, other number → Float64, bigint → Int64 (UInt64 above
 * the Int64 maximum), Date → DateTime64(3), array → Array(T) of its elements' type (integer and
 * other numbers together are Float64; any other mix is a RangeError). RangeError for anything
 * else, including null inside an array and objects inside an array.
 */
export function inferJsonValue(v: unknown): VariantValue {
  switch (typeof v) {
    case "string":
      return { type: "String", value: v };
    case "boolean":
      return { type: "Bool", value: v };
    case "number":
      return Number.isInteger(v)
        ? { type: "Int64", value: BigInt(v) }
        : { type: "Float64", value: v };
    case "bigint":
      if (v >= I64_MIN && v <= I64_MAX) return { type: "Int64", value: v };
      if (v > I64_MAX && v <= U64_MAX) return { type: "UInt64", value: v };
      throw new RangeError(`JSON value ${v} is out of the Int64 and UInt64 ranges`);
  }
  if (v instanceof Date) return { type: "DateTime64(3)", value: v };
  if (Array.isArray(v)) {
    // An empty array is Array(String).
    const items = v.map(inferJsonValue);
    let inner = items[0]?.type ?? "String";
    if (items.some((x) => x.type !== inner)) {
      if (!items.every((x) => x.type === "Int64" || x.type === "Float64")) {
        throw new RangeError(`JSON array mixes types ${[...new Set(items.map((x) => x.type))]}`);
      }
      inner = "Float64";
      for (const x of items) if (x.type === "Int64") x.value = Number(x.value);
    }
    return { type: `Array(${inner})`, value: items.map((x) => x.value) };
  }
  throw new RangeError(`cannot infer a JSON type for ${v === null ? "null" : typeof v} value`);
}

/**
 * JSON: an object per row, stored as typed paths (declared in the type, one column each), dynamic
 * paths (a Dynamic column each, listed in the serialization prefix) and shared data (paths beyond
 * max_dynamic_paths, read only). `at` returns a nested object with dotted paths as nested
 * objects; NULL and absent paths are left out. `append` flattens nested plain objects into
 * paths: a typed path takes the value as its column does, any other leaf goes to a dynamic path
 * typed by `inferJsonValue`, and null or undefined leaves the path absent (a typed path then gets
 * NULL or its type's default). Paths matching a SKIP are dropped.
 */
export class JsonColumn implements Column<Record<string, unknown>> {
  readonly type: string;
  private readonly typedPaths: string[];
  private readonly typed: Column<unknown>[];
  private readonly typedIndex: Map<string, number>;
  private readonly skip: string[];
  private readonly skipRe: RegExp[];
  private dynamic = new Map<string, DynamicColumn>();
  private shared = new MapColumn(new StringColumn(), new StringColumn());
  private rows = 0;

  constructor(typed: [path: string, column: Column<unknown>][] = [], params: JsonParams = {}) {
    const sorted = [...typed].sort((a, b) => byName(a[0], b[0]));
    this.typedPaths = sorted.map(([p]) => p);
    this.typed = sorted.map(([, c]) => c);
    this.typedIndex = new Map(this.typedPaths.map((p, i) => [p, i]));
    if (this.typedIndex.size !== sorted.length)
      throw new RangeError("JSON has a duplicate typed path");
    this.skip = params.skip ?? [];
    this.skipRe = (params.skipRegexp ?? []).map((re) => new RegExp(re));
    // The server's canonical order: settings, typed paths, SKIPs.
    const parts: string[] = [];
    if (params.maxDynamicTypes !== undefined)
      parts.push(`max_dynamic_types=${params.maxDynamicTypes}`);
    if (params.maxDynamicPaths !== undefined)
      parts.push(`max_dynamic_paths=${params.maxDynamicPaths}`);
    sorted.forEach(([p, c]) => {
      parts.push(`${quoteJsonPath(p)} ${c.type}`);
    });
    for (const p of this.skip) parts.push(`SKIP ${quoteIdent(p)}`);
    for (const re of params.skipRegexp ?? []) parts.push(`SKIP REGEXP ${quote(re)}`);
    this.type = parts.length ? `JSON(${parts.join(", ")})` : "JSON";
  }

  get length(): number {
    return this.rows;
  }

  at(i: number): Record<string, unknown> {
    if (i < 0 || i >= this.rows) {
      throw new RangeError(`index ${i} out of range [0, ${this.rows})`);
    }
    const out: Record<string, unknown> = {};
    this.typed.forEach((c, k) => {
      const v = c.at(i);
      if (v !== null) setPath(out, this.typedPaths[k] as string, v);
    });
    for (const [path, c] of this.dynamic) {
      const v = c.valueAt(i);
      if (v !== null) setPath(out, path, v);
    }
    const offsets = this.shared.offsets;
    const keys = this.shared.keyColumn as StringColumn;
    const values = this.shared.valueColumn as StringColumn;
    for (let j = i === 0 ? 0 : Number(offsets[i - 1]); j < Number(offsets[i]); j++) {
      const v = decodeSharedValue(values.bytesAt(j));
      if (v !== null && v.value !== null) setPath(out, keys.at(j), v.value);
    }
    return out;
  }

  append(value: Record<string, unknown>): void {
    if (!isPlainObject(value)) throw new RangeError("JSON expects a plain object");
    const typedValues = new Map<number, unknown>();
    const dynamicValues = new Map<string, VariantValue>();
    this.flatten(value, "", typedValues, dynamicValues);
    const rows = this.rows;
    const added: string[] = [];
    try {
      this.typed.forEach((c, k) => {
        if (typedValues.has(k)) c.append(typedValues.get(k));
        else if (c instanceof NullableColumn) c.append(null);
        else c.appendDefault();
      });
      for (const [path, v] of dynamicValues) {
        if (!this.dynamic.has(path)) {
          const d = new DynamicColumn();
          for (let i = 0; i < rows; i++) d.appendDefault();
          this.dynamic.set(path, d);
          added.push(path);
        }
        this.dynamic.get(path)?.append(v);
      }
      for (const [path, d] of this.dynamic) if (!dynamicValues.has(path)) d.appendDefault();
      this.shared.appendDefault();
      this.rows++;
    } catch (e) {
      for (const p of added) this.dynamic.delete(p);
      this.truncate(rows);
      throw e;
    }
  }

  private flatten(
    obj: Record<string, unknown>,
    prefix: string,
    typedValues: Map<number, unknown>,
    dynamicValues: Map<string, VariantValue>,
  ): void {
    for (const [k, v] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (v === null || v === undefined) continue;
      const t = this.typedIndex.get(path);
      if (t !== undefined) {
        typedValues.set(t, v);
        continue;
      }
      if (this.skipped(path)) continue;
      if (isPlainObject(v)) this.flatten(v, path, typedValues, dynamicValues);
      else dynamicValues.set(path, inferJsonValue(v));
    }
  }

  private skipped(path: string): boolean {
    return (
      this.skip.some((s) => path === s || path.startsWith(`${s}.`)) ||
      this.skipRe.some((re) => re.test(path))
    );
  }

  /** @internal An empty object. */
  appendDefault(): void {
    this.append({});
  }

  /** @internal Dynamic paths stay, NULL in every remaining row. */
  truncate(length: number): void {
    if (length < 0 || length > this.rows) {
      throw new RangeError(`cannot truncate to ${length}: length is ${this.rows}`);
    }
    for (const c of this.typed) if (c.length > length) c.truncate(length);
    for (const c of this.dynamic.values()) if (c.length > length) c.truncate(length);
    if (this.shared.length > length) this.shared.truncate(length);
    this.rows = length;
  }

  /** Keeps the dynamic paths (a block lists them before its data), NULL until appended to. */
  reset(): void {
    for (const c of this.typed) c.reset();
    for (const c of this.dynamic.values()) c.reset();
    this.shared.reset();
    this.rows = 0;
  }

  /** @internal Reads the dynamic paths and the prefixes of every path. */
  readPrefix(r: ByteReader): void {
    const begin = r.offset;
    try {
      const version = r.u64();
      if (version === STRING) {
        throw new DecodeError(
          "the JSON string serialization is not supported (output_format_native_write_json_as_string)",
        );
      }
      if (version === FLATTENED) {
        throw new DecodeError(
          "the flattened JSON serialization is not supported (output_format_native_use_flattened_dynamic_and_json_serialization)",
        );
      }
      if (version !== V1 && version !== V2) {
        throw new DecodeError(`unsupported JSON serialization version ${version}`);
      }
      if (version === V1) r.uvarint(); // max dynamic paths
      const paths: string[] = [];
      for (let n = r.uvarint(); n > 0; n--) paths.push(r.string());
      for (const c of this.typed) c.readPrefix(r);
      const dynamic = new Map<string, DynamicColumn>();
      for (const p of paths) {
        const d = new DynamicColumn();
        d.readPrefix(r);
        dynamic.set(p, d);
      }
      this.shared.readPrefix(r);
      this.dynamic = dynamic;
    } catch (e) {
      r.offset = begin;
      throw e;
    }
  }

  /** @internal Writes the V1 prefix, as the server sends it to this client. */
  writePrefix(w: ByteWriter): void {
    const paths = this.dynamicPaths();
    w.u64(V1);
    w.uvarint(paths.length);
    w.uvarint(paths.length);
    for (const p of paths) w.string(p);
    for (const c of this.typed) c.writePrefix(w);
    for (const p of paths) this.dynamic.get(p)?.writePrefix(w);
    this.shared.writePrefix(w);
  }

  /** @internal Atomic: on error the reader is rewound and the column is empty. */
  decode(r: ByteReader, rows: number): void {
    const begin = r.offset;
    try {
      for (const c of this.typed) c.decode(r, rows);
      for (const c of this.dynamic.values()) c.decode(r, rows);
      this.shared.decode(r, rows);
      this.rows = rows;
    } catch (e) {
      r.offset = begin;
      this.reset();
      throw e;
    }
  }

  /** @internal */
  encode(w: ByteWriter): void {
    for (const c of this.typed) c.encode(w);
    for (const p of this.dynamicPaths()) this.dynamic.get(p)?.encode(w);
    this.shared.encode(w);
  }

  /** Dynamic paths in the order they are written: sorted, as the server writes them. */
  private dynamicPaths(): string[] {
    return [...this.dynamic.keys()].sort(byName);
  }
}
