import { readFileSync } from "node:fs";
import { describe, expect, inject, it } from "vitest";
import { connect } from "../../src/client/connection.js";
import { splitStreamException } from "../../src/client/http-errors.js";

// The parameter matrix runs on both transports in query.test.ts.
describe("HTTP exception text", () => {
  it("matches the live TCP message for a non-ASCII exception (captured trailer)", async () => {
    const dir = new URL("../../testdata/http/", import.meta.url);
    const meta = JSON.parse(readFileSync(new URL("midstream-nonascii.json", dir), "utf8")) as {
      query: string;
      headers: Record<string, string>;
      tcp_message: string;
    };
    const conn = await connect(inject("chUrl"));
    let tcp: unknown;
    try {
      for await (const _ of await conn.query(meta.query.replace(/ FORMAT Native$/, ""))) {
        // drain
      }
    } catch (e) {
      tcp = e;
    } finally {
      await conn.close();
    }
    expect((tcp as { message?: string } | undefined)?.message).toBe(meta.tcp_message);

    const body = new Uint8Array(readFileSync(new URL("midstream-nonascii.body", dir)));
    async function* once(): AsyncGenerator<Uint8Array> {
      yield body;
    }
    const split = splitStreamException(new Headers(meta.headers), once(), false);
    for await (const _ of split.chunks) {
      // drain
    }
    expect(split.error?.message).toBe(meta.tcp_message);
  });
});
