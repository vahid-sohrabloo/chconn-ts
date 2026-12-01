import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NativeReader, NativeWriter } from "../../src/format/index.js";

// server.native: the server's own HTTP FORMAT Native bytes for a fixture's query, captured by
// tools/capture-json-output.mjs (ClickHouse 26.8). data.native: the TCP blocks of the same query,
// decoded and re-encoded by chconn.
const root = new URL("../../testdata/compat/", import.meta.url);
const cases = readdirSync(root)
  .filter((name) => existsSync(new URL(`${name}/server.native`, root)))
  .sort();

describe("Native decode then encode is byte-identical to ClickHouse 26.8", () => {
  it("has a server.native for every added type family", () => {
    expect(cases).toEqual(
      expect.arrayContaining([
        "bfloat16",
        "empty_tuple",
        "geo",
        "intervals",
        "simple_aggregate",
        "time",
      ]),
    );
  });

  for (const name of cases) {
    it(name, async () => {
      const server = new Uint8Array(readFileSync(new URL(`${name}/server.native`, root)));
      const chunks: Uint8Array[] = [];
      const writer = new NativeWriter({ write: (c) => void chunks.push(c.slice()) });
      for await (const block of new NativeReader([server])) {
        const cols: Record<string, (typeof block.columns)[number]> = {};
        block.names.forEach((n, i) => {
          cols[n] = block.columns[i] as (typeof block.columns)[number];
        });
        await writer.writeBlock(cols);
      }
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(server));
      // What chconn decoded over TCP and wrote back is also the server's own bytes.
      expect(readFileSync(new URL(`${name}/data.native`, root))).toEqual(Buffer.from(server));
    });
  }
});
