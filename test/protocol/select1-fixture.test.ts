import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Block } from "../../src/format/block.js";
import { StreamDecoder } from "../../src/format/stream-decoder.js";
import { decodeServerMessage, type ServerMessage } from "../../src/protocol/server-packets.js";

// Server bytes for `SELECT 1` (no compression) right after the handshake, captured from
// ClickHouse 26.8 at revision 54464 by tools/capture-select1.mjs.
const bytes = new Uint8Array(
  readFileSync(new URL("../../testdata/tcp/select1-54464.bin", import.meta.url)),
);
const ctx = { revision: 54464, compression: false };

const values = (b: Block) =>
  b.columns.map((c) => Array.from({ length: c.length }, (_, i) => c.at(i)));

function decodeAll(chunks: Uint8Array[]): ServerMessage[] {
  const dec = new StreamDecoder((r) => decodeServerMessage(r, ctx));
  const out: ServerMessage[] = [];
  for (const c of chunks) out.push(...dec.push(c));
  out.push(...dec.end());
  return out;
}

describe("captured SELECT 1 response at revision 54464", () => {
  it("decodes to the header block, the row, and EndOfStream", () => {
    const msgs = decodeAll([bytes]);
    expect(msgs.at(-1)?.kind).toBe("end");
    const data = msgs.flatMap((m) => (m.kind === "data" ? [m.block] : []));
    expect(data[0]?.rows).toBe(0);
    expect(data[0]?.names).toEqual(["1"]);
    expect(data[0]?.columns[0]?.type).toBe("UInt8");
    const rows = data.filter((b) => b.rows > 0);
    expect(rows.map(values)).toEqual([[[1]]]);
    expect(msgs.some((m) => m.kind === "progress")).toBe(true);
    expect(msgs.some((m) => m.kind === "profileEvents")).toBe(true);
    for (const m of msgs) {
      expect(["data", "progress", "profileInfo", "profileEvents", "tableColumns", "end"]).toContain(
        m.kind,
      );
    }
  });

  it("decodes the same at every cut point", () => {
    const kinds = decodeAll([bytes]).map((m) => m.kind);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const got = decodeAll([bytes.subarray(0, cut), bytes.subarray(cut)]).map((m) => m.kind);
      expect(got).toEqual(kinds);
    }
  });
});
