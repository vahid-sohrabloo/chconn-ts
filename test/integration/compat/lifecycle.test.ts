import { randomUUID } from "node:crypto";
import net from "node:net";
import { Readable } from "node:stream";
import type { ClickHouseClient as OfficialClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type ClickHouseClient, ClickHouseError } from "../../../src/compat/index.js";
import { compareJson, compat, official } from "./harness.js";

type Client = ClickHouseClient | OfficialClient;
type Config = Parameters<typeof compat>[1];
type ExecArgs = Parameters<ClickHouseClient["exec"]>[0];

let admin: OfficialClient;
let n = 0;

beforeAll(() => {
  // No keep-alive: its sockets do not stay open between the socket counts below.
  admin = official({ keep_alive: { enabled: false } });
});
afterAll(async () => {
  await admin.close();
});

async function caught(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

const fields = (e: Error & { code?: unknown; type?: unknown }) => ({
  ctor: e.constructor.name,
  message: e.message,
  code: e.code,
  type: e.type,
});

async function text(s: AsyncIterable<unknown>): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(Buffer.from(c as Uint8Array));
  return Buffer.concat(parts).toString();
}

/** The two clients, with the same options. */
function pair(config: Config = {}): [ClickHouseClient, OfficialClient] {
  return [compat("http", config), official(config as never)];
}

/** Calls `op` of both clients with `params`; both must reject the same way. */
async function bothFail(
  op: "command" | "exec" | "query",
  params: ExecArgs,
  config: Config = {},
): Promise<Error> {
  const [c, o] = pair(config);
  await using _c = c;
  await using _o = o;
  const got = await caught((c[op] as (p: unknown) => Promise<unknown>)(params));
  const want = await caught((o[op] as (p: unknown) => Promise<unknown>)(params));
  expect(fields(got)).toEqual(fields(want));
  return got;
}

async function table(): Promise<string> {
  const name = `compat_lifecycle_${process.pid}_${n++}`;
  await admin.command({
    query: `CREATE TABLE ${name} (id UInt32, s String) ENGINE MergeTree ORDER BY id`,
  });
  return name;
}

async function contents(name: string): Promise<unknown> {
  const rs = await admin.query({
    query: `SELECT * FROM ${name} ORDER BY ALL`,
    format: "JSONEachRow",
  });
  return rs.json();
}

/** The parts of a command/exec result that do not vary between runs. */
function stable(r: {
  query_id: string;
  summary?: { written_rows?: string } | undefined;
  http_status_code?: number | undefined;
  response_headers: Record<string, unknown>;
}) {
  return {
    keys: Object.keys(r),
    http_status_code: r.http_status_code,
    summary_keys: r.summary === undefined ? undefined : Object.keys(r.summary),
    written_rows: r.summary?.written_rows,
    query_id: typeof r.query_id,
    content_type: r.response_headers["content-type"],
  };
}

describe("compat command() over HTTP equals the official client", () => {
  it("DDL: the same result shape, and the statement runs", async () => {
    const [c, o] = pair();
    await using _c = c;
    await using _o = o;
    const name = `compat_lifecycle_ddl_${process.pid}`;
    const got = await c.command({
      query: `CREATE TABLE ${name} (x UInt8) ENGINE Memory;`,
      query_id: `q-ddl-${randomUUID()}`,
    });
    const want = await o.command({ query: `DROP TABLE ${name}` });
    expect(stable(got)).toEqual(stable(want));
    expect(Object.keys(got)).toEqual(["query_id", "summary", "response_headers"]);
    expect(got.query_id).toMatch(/^q-ddl-/);
    expect(got.response_headers["x-clickhouse-query-id"]).toBe(got.query_id);
  });

  it("a SELECT: the result is drained", async () => {
    const [c, o] = pair({ max_open_connections: 1 });
    await using _c = c;
    await using _o = o;
    const q = { query: "SELECT number FROM numbers(100000)" };
    const got = await c.command(q);
    expect(stable(got)).toEqual(stable(await o.command(q)));
    // The connection is free again.
    expect(stable(await c.command(q))).toEqual(stable(got));
  });

  it("a server error: the same ClickHouseError", async () => {
    const e = await bothFail("command", { query: "SELECT * FROM no_such_table_here" });
    expect(e).toBeInstanceOf(ClickHouseError);
  });

  it("ignore_error_response: resolves", async () => {
    const [c, o] = pair();
    await using _c = c;
    await using _o = o;
    const q = { query: "SELECT * FROM no_such_table_here", ignore_error_response: true };
    expect(stable(await c.command(q))).toEqual(stable(await o.command(q)));
  });
});

describe("compat exec() over HTTP equals the official client", () => {
  it("reads the raw stream of a FORMAT CSV query", async () => {
    const [c, o] = pair();
    await using _c = c;
    await using _o = o;
    const q = { query: "SELECT number, toString(number) AS s, 'a\"b' FROM numbers(5) FORMAT CSV" };
    const got = await c.exec(q);
    const want = await o.exec(q);
    expect(stable(got)).toEqual(stable(want));
    expect(Object.keys(got)).toEqual([
      "stream",
      "query_id",
      "summary",
      "response_headers",
      "http_status_code",
    ]);
    const gotText = await text(got.stream);
    expect(gotText).toBe(await text(want.stream));
    expect(gotText).toContain('4,"4","a""b"\n');
  });

  it("with response and request compression: the same text", async () => {
    const config = { compression: { response: true, request: true } };
    const [c, o] = pair(config);
    await using _c = c;
    await using _o = o;
    const q = { query: "SELECT number FROM numbers(100000) FORMAT TSV" };
    expect(await text((await c.exec(q)).stream)).toBe(await text((await o.exec(q)).stream));
  });

  it("with { codec: 'zstd' } both ways: the same text", async () => {
    const zstd = { codec: "zstd" } as const;
    const [c, o] = pair({ compression: { response: zstd, request: zstd } });
    await using _c = c;
    await using _o = o;
    const q = { query: "SELECT number FROM numbers(100000) FORMAT TSV" };
    expect(await text((await c.exec(q)).stream)).toBe(await text((await o.exec(q)).stream));
  });

  it("decompress_response_stream: false still gives decompressed bytes", async () => {
    await using c = compat("http", { compression: { response: true } });
    const r = await c.exec({ query: "SELECT 1 FORMAT CSV", decompress_response_stream: false });
    expect(await text(r.stream)).toBe("1\n");
  });

  it("with values: a CSV stream into an INSERT, trailing semicolons removed", async () => {
    const [c, o] = pair();
    await using _c = c;
    await using _o = o;
    const [tc, to] = [await table(), await table()];
    const make = (t: string) => ({
      query: `  INSERT INTO ${t} FORMAT CSV ;; `,
      values: Readable.from(["1,a\n", '2,"b,""c"\n']),
    });
    const got = await c.exec(make(tc));
    const want = await o.exec(make(to));
    expect(stable(got)).toEqual(stable(want));
    expect(await text(got.stream)).toBe(await text(want.stream));
    const rows = await contents(tc);
    compareJson(rows, await contents(to));
    expect(rows).toEqual([
      { id: 1, s: "a" },
      { id: 2, s: 'b,"c' },
    ]);
  });

  it("with values: a query of only semicolons is sent unchanged", async () => {
    const [c, o] = pair();
    await using _c = c;
    await using _o = o;
    const run = (cl: Client) => caught(cl.exec({ query: ";;", values: Readable.from(["1,a\n"]) }));
    const got = await run(c);
    expect(fields(got)).toEqual(fields(await run(o)));
  });

  it("with values: a server error destroys the values stream", async () => {
    await using c = compat("http");
    const values = Readable.from(["1,a\n"]);
    const e = await caught(c.exec({ query: "INSERT INTO no_such_table_here FORMAT CSV", values }));
    expect(e).toBeInstanceOf(ClickHouseError);
    expect(values.destroyed).toBe(true);
  });

  it("a server error: the same ClickHouseError", async () => {
    const e = await bothFail("exec", { query: "SELECT * FROM no_such_table_here FORMAT CSV" });
    expect(e).toBeInstanceOf(ClickHouseError);
  });

  it("ignore_error_response: the error body as the stream, with its status", async () => {
    for (const compression of [false, true]) {
      const [c, o] = pair({ compression: { response: compression } });
      await using _c = c;
      await using _o = o;
      const q = { query: "SELECT * FROM no_such_table_here", ignore_error_response: true };
      const got = await c.exec(q);
      const want = await o.exec(q);
      expect(stable(got)).toEqual(stable(want));
      expect(got.http_status_code).toBe(404);
      const body = await text(got.stream);
      expect(body).toBe(await text(want.stream));
      expect(body).toMatch(/^Code: 60\. DB::Exception: .*\(UNKNOWN_TABLE\)/);
    }
  });
});

describe("compat ping() over HTTP equals the official client", () => {
  it("a dead port: { success: false, error } with the same error", async () => {
    for (const select of [false, true]) {
      const [c, o] = pair({ url: "http://127.0.0.1:1" });
      await using _c = c;
      await using _o = o;
      const got = await c.ping({ select });
      const want = await o.ping({ select });
      expect(Object.keys(got)).toEqual(["success", "error"]);
      expect(got.success === false && fields(got.error)).toEqual(
        want.success === false && fields(want.error),
      );
      expect(got.success === false && fields(got.error)).toMatchObject({ code: "ECONNREFUSED" });
    }
  });
});

describe("request_timeout", () => {
  for (const op of ["query", "command", "exec"] as const) {
    it(`${op}: no response within request_timeout gives Timeout error.`, async () => {
      const e = await bothFail(op, { query: "SELECT sleep(2)" }, { request_timeout: 500 });
      expect(fields(e)).toEqual({
        ctor: "Error",
        message: "Timeout error.",
        code: undefined,
        type: undefined,
      });
    });
  }

  it("the connection is usable after a timeout", async () => {
    await using c = compat("http", { request_timeout: 500, max_open_connections: 1 });
    await caught(c.command({ query: "SELECT sleep(2)" }));
    const r = await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" });
    expect(await r.json()).toEqual([{ x: 1 }]);
  });

  it("an insert whose values stall: Timeout error.", async () => {
    const [c, o] = pair({ request_timeout: 500 });
    await using _c = c;
    await using _o = o;
    async function* slow() {
      yield "1,a\n";
      await new Promise((r) => setTimeout(r, 1500));
      yield "2,b\n";
    }
    const [tc, to] = [await table(), await table()];
    const make = (t: string) => ({
      table: t,
      values: Readable.from(slow(), { objectMode: false }),
      format: "CSV" as const,
    });
    const got = await caught(c.insert(make(tc)));
    expect(fields(got)).toEqual(fields(await caught(o.insert(make(to)))));
    expect(got.message).toBe("Timeout error.");
  });

  it("a reader that stalls mid-stream: Timeout error. (documented: the official client's 'aborted')", async () => {
    await using c = compat("http", { request_timeout: 500 });
    const r = await c.exec({
      query: "SELECT number FROM system.numbers LIMIT 100000000 FORMAT CSV",
    });
    const e = await caught(
      (async () => {
        let first = true;
        for await (const _ of r.stream) {
          if (first) await new Promise((res) => setTimeout(res, 1500));
          first = false;
        }
      })(),
    );
    expect(fields(e)).toEqual({
      ctor: "Error",
      message: "Timeout error.",
      code: undefined,
      type: undefined,
    });
  });

  it("request_timeout: 0 disables it", async () => {
    await using c = compat("http", { request_timeout: 0 });
    const r = await c.command({ query: "SELECT sleep(1)" });
    expect(r.query_id).toBeTypeOf("string");
  });

  it("request_timeout of 2^31 or Infinity: no limit, as socketTimeoutMs, and no warning", async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => void warnings.push(w.name);
    process.on("warning", onWarning);
    try {
      for (const request_timeout of [2 ** 31, Number.POSITIVE_INFINITY]) {
        await using c = compat("http", { request_timeout });
        expect(await c.ping()).toEqual({ success: true });
        expect(await c.ping({ select: true })).toEqual({ success: true });
        await c.command({ query: "SELECT 1" });
        expect(
          await (await c.query({ query: "SELECT 1 AS x", format: "JSONEachRow" })).json(),
        ).toEqual([{ x: 1 }]);
      }
      // Warnings are emitted on the next tick.
      await new Promise((r) => setImmediate(r));
      expect(warnings).toEqual([]);
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("a server that never answers: Timeout error. at about request_timeout", async () => {
    // A server that accepts the connection and never answers.
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as net.AddressInfo).port;
      const [c, o] = pair({ url: `http://127.0.0.1:${port}`, request_timeout: 500 });
      await using _c = c;
      await using _o = o;
      const started = Date.now();
      const got = await caught(c.command({ query: "SELECT 1" }));
      const elapsed = Date.now() - started;
      expect(fields(got)).toEqual(fields(await caught(o.command({ query: "SELECT 1" }))));
      expect(got.message).toBe("Timeout error.");
      expect(elapsed).toBeLessThan(3000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  });

  it("a slow link: each request within request_timeout succeeds, however long the start", async () => {
    // A proxy that delays each chunk by 300 ms each way (600 ms round trip). Opening a pooled
    // connection takes three round trips (`/ping`, the server info, the statement), more than
    // request_timeout in all; as the official client, each request is timed on its own.
    const upstream = new URL(inject("chHttpUrl"));
    const delayed = (from: net.Socket, to: net.Socket) => {
      let queue = Promise.resolve();
      from.on("data", (chunk: Buffer) => {
        const due = Date.now() + 300;
        queue = queue
          .then(() => new Promise((r) => setTimeout(r, Math.max(0, due - Date.now()))))
          .then(() => void (to.destroyed || to.write(chunk)));
      });
      from.on("end", () => void queue.then(() => to.end()));
      from.on("error", () => to.destroy());
    };
    const sockets: net.Socket[] = [];
    const proxy = net.createServer((client) => {
      const server = net.connect(Number(upstream.port), upstream.hostname);
      sockets.push(client, server);
      delayed(client, server);
      delayed(server, client);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const url = new URL(upstream);
      url.host = `127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
      const [c, o] = pair({ url: url.toString(), request_timeout: 1000 });
      await using _c = c;
      await using _o = o;
      const params = { query: "SELECT 1 AS x", format: "JSONEachRow" } as const;
      expect(await (await o.query(params)).json()).toEqual([{ x: 1 }]);
      expect(await (await c.query(params)).json()).toEqual([{ x: 1 }]);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => proxy.close(r));
    }
  });

  it("ping: no response within request_timeout gives success: false", async () => {
    // A server that accepts the connection and never answers.
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as net.AddressInfo).port;
      const [c, o] = pair({ url: `http://127.0.0.1:${port}`, request_timeout: 300 });
      await using _c = c;
      await using _o = o;
      const got = await c.ping();
      const want = await o.ping();
      expect(got.success === false && fields(got.error)).toEqual(
        want.success === false && fields(want.error),
      );
      expect(got.success === false && got.error.message).toBe("Timeout error.");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("abort_signal", () => {
  for (const op of ["command", "exec"] as const) {
    it(`${op}: aborted while waiting for the response: The user aborted a request.`, async () => {
      const [c, o] = pair({ max_open_connections: 1 });
      await using _c = c;
      await using _o = o;
      const run = (cl: Client) => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 200);
        return caught(
          (cl[op] as (p: unknown) => Promise<unknown>)({
            query: "SELECT sleep(2)",
            abort_signal: ac.signal,
          }),
        );
      };
      const got = await run(c);
      expect(fields(got)).toEqual(fields(await run(o)));
      expect(got.message).toBe("The user aborted a request.");
      // The connection is free again.
      expect((await c.command({ query: "SELECT 1" })).query_id).toBeTypeOf("string");
    });

    it(`${op}: already aborted: The user aborted a request. (documented: the official client ignores it)`, async () => {
      await using c = compat("http");
      const e = await caught(
        (c[op] as (p: unknown) => Promise<unknown>)({
          query: "SELECT 1",
          abort_signal: AbortSignal.abort(),
        }),
      );
      expect(fields(e)).toEqual({
        ctor: "Error",
        message: "The user aborted a request.",
        code: undefined,
        type: undefined,
      });
    });
  }

  it("command: aborted while the response is drained: The user aborted a request. (documented: the official client ignores it)", async () => {
    await using c = compat("http", { max_open_connections: 1 });
    const ac = new AbortController();
    const p = caught(
      c.command({
        query: "SELECT number FROM system.numbers LIMIT 5000000000",
        abort_signal: ac.signal,
      }),
    );
    // The response has started: system.numbers streams at once.
    setTimeout(() => ac.abort(), 500);
    expect(fields(await p)).toEqual({
      ctor: "Error",
      message: "The user aborted a request.",
      code: undefined,
      type: undefined,
    });
    expect((await c.command({ query: "SELECT 1" })).query_id).toBeTypeOf("string");
  });

  it("ping: already aborted gives success: false (documented: the official client ignores it)", async () => {
    await using c = compat("http");
    const r = await c.ping({ select: false, abort_signal: AbortSignal.abort() });
    expect(r.success).toBe(false);
  });

  it("exec: aborted while the stream is read: Node's AbortError (documented: the official client ignores it)", async () => {
    await using c = compat("http", { max_open_connections: 1 });
    const ac = new AbortController();
    const r = await c.exec({
      query: "SELECT number FROM system.numbers LIMIT 100000000 FORMAT CSV",
      abort_signal: ac.signal,
    });
    let bytes = 0;
    const e = await caught(
      (async () => {
        for await (const chunk of r.stream) {
          bytes += (chunk as Uint8Array).length;
          if (bytes > 100_000) ac.abort();
        }
      })(),
    );
    expect(e.name).toBe("AbortError");
    expect((await c.command({ query: "SELECT 1" })).query_id).toBeTypeOf("string");
  });
});

/**
 * Records every TCP socket this process connects until `stop()` (idle keep-alive sockets are
 * unref'd, so `process.getActiveResourcesInfo()` would not count them).
 */
function trackSockets(): { opened: net.Socket[]; stop(): void } {
  const opened: net.Socket[] = [];
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    opened.push(this);
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof connect;
  return {
    opened,
    stop: () => {
      net.Socket.prototype.connect = connect;
    },
  };
}

/** Statements on the server sent with `application` in their User-Agent. */
async function running(application: string): Promise<number> {
  const rs = await admin.query({
    query:
      "SELECT count() AS n FROM system.processes WHERE position(http_user_agent, {a:String}) > 0",
    query_params: { a: application },
    format: "JSONEachRow",
  });
  const [row] = (await rs.json()) as { n: string | number }[];
  return Number(row?.n);
}

describe("resources", () => {
  for (const kind of ["compat", "official"] as const) {
    it(`${kind}: close() closes every socket and ends the client's statements on the server`, async () => {
      const application = `lifecycle-${randomUUID()}`;
      const tracked = trackSockets();
      const c: Client =
        kind === "compat" ? compat("http", { application }) : official({ application });
      let held: Awaited<ReturnType<Client["exec"]>>;
      try {
        // A result that is never read, and statements that finished (idle keep-alive sockets).
        held = await c.exec({ query: "SELECT number FROM system.numbers FORMAT CSV" });
        held.stream.on("error", () => {});
        await Promise.all([1, 2, 3].map(() => c.command({ query: "SELECT 1" })));
      } finally {
        tracked.stop();
      }
      const open = () => tracked.opened.filter((s) => !s.destroyed).length;
      expect(open()).toBeGreaterThanOrEqual(2);
      await expect.poll(() => running(application)).toBe(1);
      await c.close();
      await expect.poll(open).toBe(0);
      await expect.poll(() => running(application), { timeout: 10_000 }).toBe(0);
    });

    it(`${kind}: close() after a failed statement handed its connection to a queued one`, async () => {
      const application = `lifecycle-${randomUUID()}`;
      const config = { application, max_open_connections: 1 };
      const tracked = trackSockets();
      const c: Client = kind === "compat" ? compat("http", config) : official(config);
      try {
        // A fails on the server; B waits for A's connection and its result is never read.
        const a = caught(c.command({ query: `SELECT * FROM missing_${process.pid}_${n++}` }));
        const b = c.exec({ query: "SELECT number FROM system.numbers FORMAT CSV" });
        expect(fields(await a).type).toBe("UNKNOWN_TABLE");
        (await b).stream.on("error", () => {});
      } finally {
        tracked.stop();
      }
      const open = () => tracked.opened.filter((s) => !s.destroyed).length;
      await expect.poll(() => running(application)).toBe(1);
      await c.close();
      await expect.poll(open).toBe(0);
      await expect.poll(() => running(application), { timeout: 10_000 }).toBe(0);
    });

    it(`${kind}: an exec stream that is not read holds its connection until it is destroyed`, async () => {
      const config = { max_open_connections: 1 };
      await using c: Client = kind === "compat" ? compat("http", config) : official(config);
      const held = await c.exec({ query: "SELECT number FROM numbers(10) FORMAT CSV" });
      let done = false;
      const next = c.command({ query: "SELECT 1" }).then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(done).toBe(false);
      held.stream.destroy();
      expect((await next).query_id).toBeTypeOf("string");
    });
  }
});
