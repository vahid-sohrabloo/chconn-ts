import type { Column } from "../../src/columns/column.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";

export function roundTrip<T>(
  make: () => Column<T>,
  values: T[],
): { bytes: Uint8Array; decoded: Column<T> } {
  const col = make();
  for (const v of values) col.append(v);
  const w = new ByteWriter();
  col.encode(w);
  const bytes = w.finish().slice();
  const decoded = make();
  decoded.decode(new ByteReader(bytes), values.length);
  return { bytes, decoded };
}
