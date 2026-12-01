import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createClient } from "../../src/compat/index.js";
import type { ErrorLogParams, Logger } from "../../src/compat/logger.js";
import { encodeFrame } from "../../src/compress/frame.js";

/** A LoggerClass that records errors into `out`. */
function capture(out: ErrorLogParams[]): new () => Logger {
  return class implements Logger {
    trace() {}
    debug() {}
    info() {}
    warn() {}
    error(p: ErrorLogParams) {
      out.push(p);
    }
  };
}

/** A client whose requests fail: nothing listens on port 1. */
function refused(out: ErrorLogParams[], compression?: { response: boolean }) {
  return createClient({
    url: "http://127.0.0.1:1",
    log: { LoggerClass: capture(out) },
    clickhouse_settings: { a_client: 1 },
    session_id: "s1",
    ...(compression === undefined ? {} : { compression }),
  });
}

async function rejects(p: Promise<unknown>): Promise<void> {
  await expect(p).rejects.toThrow();
}

// The expected args are what @clickhouse/client 1.25.0 logs for the same calls, but no
// `connection_id` (documented).
describe("a failed request is logged as the official client", () => {
  it("query(): Query: HTTP request error.", async () => {
    const out: ErrorLogParams[] = [];
    await using c = refused(out);
    await rejects(
      c.query({
        query: "SELECT 1",
        query_id: "q1",
        format: "JSONEachRow",
        clickhouse_settings: { b_call: "x" },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.message).toBe("Query: HTTP request error.");
    expect(out[0]?.module).toBe("Connection");
    expect(out[0]?.err).toBeInstanceOf(Error);
    expect(out[0]?.args).toStrictEqual({
      operation: "Query",
      query_id: "q1",
      with_abort_signal: false,
      session_id: "s1",
      decompress_response: undefined,
      clickhouse_settings: { a_client: 1, b_call: "x", default_format: "JSONEachRow" },
    });
  });

  it("query() with response compression: the codec is lz4 (documented)", async () => {
    const out: ErrorLogParams[] = [];
    await using c = refused(out, { response: true });
    await rejects(
      c.query({ query: "SELECT 1", query_id: "q1", abort_signal: AbortSignal.timeout(60_000) }),
    );
    expect(out[0]?.args).toStrictEqual({
      operation: "Query",
      query_id: "q1",
      with_abort_signal: true,
      session_id: "s1",
      decompress_response: "lz4",
      clickhouse_settings: { a_client: 1, default_format: "JSON" },
    });
  });

  it("insert(): the client's and the call's settings, merged", async () => {
    const out: ErrorLogParams[] = [];
    await using c = refused(out);
    await rejects(
      c.insert({ table: "t", values: [[1]], query_id: "q2", clickhouse_settings: { b_call: "x" } }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.message).toBe("Insert: HTTP request error.");
    expect(out[0]?.args).toStrictEqual({
      operation: "Insert",
      query_id: "q2",
      with_abort_signal: false,
      session_id: "s1",
      clickhouse_settings: { a_client: 1, b_call: "x" },
    });
  });

  for (const op of ["command", "exec"] as const) {
    const name = op === "command" ? "Command" : "Exec";
    it(`${op}(): ${name}: HTTP request error., and the Node socket error`, async () => {
      const out: ErrorLogParams[] = [];
      await using c = refused(out);
      const e = await c[op]({
        query: "SELECT 1",
        query_id: "q3",
        clickhouse_settings: { b_call: "x" },
      }).catch((err: unknown) => err);
      expect(e).toMatchObject({
        code: "ECONNREFUSED",
        message: "connect ECONNREFUSED 127.0.0.1:1",
      });
      expect(out).toHaveLength(1);
      expect(out[0]?.message).toBe(`${name}: HTTP request error.`);
      expect(out[0]?.module).toBe("Connection");
      expect(out[0]?.err).toBe(e);
      expect(out[0]?.args).toStrictEqual({
        operation: name,
        query_id: "q3",
        with_abort_signal: false,
        session_id: "s1",
        clickhouse_settings: { a_client: 1, b_call: "x" },
      });
    });
  }
});

describe("the FORMAT clause check over TCP", () => {
  it("is linear in the number of `format <word>` pairs", async () => {
    // No clause: the check passes, then the connect fails (nothing listens on port 1).
    await using c = createClient({ url: "clickhouse://127.0.0.1:1" });
    const query = `SELECT ${"format x, ".repeat(80_000)}1`;
    const started = performance.now();
    await expect(c.query({ query, format: "JSON" })).rejects.toThrow("ECONNREFUSED");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("insert() over HTTP", () => {
  for (const request of [false, true]) {
    it(`an abort while an array's body is sent rejects and closes the socket (request compression ${request})`, async () => {
      let received = 0;
      let closed = false;
      let insert: http.IncomingMessage | undefined;
      const server = http.createServer((req, res) => {
        if (req.url?.endsWith("/ping")) return void res.end("Ok.\n");
        const url = new URL(req.url ?? "/", "http://x");
        if (!url.searchParams.has("query")) {
          // The server-info query.
          const info = new TextEncoder().encode('{"v":"26.8.1.1","tz":"UTC","name":"fake"}\n');
          req.resume();
          req.on("end", () =>
            res.end(url.searchParams.get("compress") === "1" ? encodeFrame(info, "lz4") : info),
          );
          return;
        }
        // The INSERT: read a little, then never again, so the client is left mid-body.
        insert = req;
        req.socket.on("close", () => {
          closed = true;
        });
        req.once("data", (c: Buffer) => {
          received += c.length;
          req.pause();
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const port = (server.address() as AddressInfo).port;
        await using c = createClient({
          url: `http://127.0.0.1:${port}`,
          compression: { request, response: false },
        });
        // ~20 MB of text: far more than the socket buffers take.
        const rows = Array.from({ length: 300_000 }, (_, i) => [i, "x".repeat(60)]);
        const ac = new AbortController();
        const p = c.insert({ table: "t", values: rows, abort_signal: ac.signal });
        await until(() => received > 0);
        ac.abort();
        await expect(p).rejects.toThrow(new Error("The user aborted a request."));
        // The client closed the socket: reading the rest, the server sees it end.
        insert?.resume();
        await until(() => closed);
        expect(received).toBeLessThan(1024 * 1024);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
  }
});

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}
