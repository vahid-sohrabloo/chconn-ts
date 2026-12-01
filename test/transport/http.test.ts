import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConnectionError } from "../../src/errors.js";
import { type HttpResponse, httpRequest } from "../../src/transport/http.js";

type Peeking = HttpResponse & { readonly queuedBytes: number };

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

interface TestServer {
  url: string;
  port: number;
  /** Connections the server currently has open. */
  open(): number;
  /** Connections accepted so far. */
  accepted(): number;
}

function track(server: net.Server): { open(): number; accepted(): number } {
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  server.on("connection", (s: net.Socket) => {
    accepted++;
    sockets.add(s);
    s.on("error", () => {});
    s.on("close", () => sockets.delete(s));
  });
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return { open: () => sockets.size, accepted: () => accepted };
}

async function serve(handler: http.RequestListener): Promise<TestServer> {
  const server = http.createServer(handler);
  const counts = track(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/`, port, ...counts };
}

function agent(): http.Agent {
  const a = new http.Agent({ keepAlive: true });
  cleanups.push(() => a.destroy());
  return a;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected rejection");
}

async function readText(r: HttpResponse): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of r.chunks) parts.push(Buffer.from(c));
  return Buffer.concat(parts).toString("utf8");
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("httpRequest", () => {
  it("round-trips a GET: status, web Headers, body, complete", async () => {
    const s = await serve((req, res) => {
      res.setHeader("X-Test", "yes");
      res.end(`${req.method} ${req.url} ${req.headers["x-in"]}`);
    });
    const r = await httpRequest({
      url: `${s.url}ping?a=1`,
      method: "GET",
      headers: new Headers({ "X-In": "hello" }),
      timeoutMs: 2000,
      agent: agent(),
    });
    expect(r.status).toBe(200);
    expect(r.headers).toBeInstanceOf(Headers);
    expect(r.headers.get("x-test")).toBe("yes");
    expect(await readText(r)).toBe("GET /ping?a=1 hello");
    expect(r.complete).toBe(true);
  });

  it("sends a string, a byte and a record-of-headers POST body", async () => {
    const s = await serve((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => res.end(`${req.headers["x-k"]}:${Buffer.concat(parts).toString()}`));
    });
    const a = agent();
    const base = { url: s.url, method: "POST" as const, timeoutMs: 2000, agent: a };
    const r1 = await httpRequest({ ...base, headers: { "X-K": "1" }, body: "SELECT 1" });
    expect(await readText(r1)).toBe("1:SELECT 1");
    const r2 = await httpRequest({ ...base, headers: { "X-K": "2" }, body: Uint8Array.of(65, 66) });
    expect(await readText(r2)).toBe("2:AB");
  });

  it("sends an iterable body of string and byte chunks: strings as TextEncoder UTF-8", async () => {
    let received = Buffer.alloc(0);
    const s = await serve((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        received = Buffer.concat(parts);
        res.end();
      });
    });
    // Non-ASCII, astral, lone high and low surrogates (TextEncoder writes U+FFFD for those).
    const text = "a\u00e9\u6f22\ud83d\ude00\ud800x\udc00\n";
    async function* body(): AsyncGenerator<Uint8Array | string> {
      yield text;
      yield Uint8Array.of(0x41);
      yield text.repeat(50_000);
    }
    const r = await httpRequest({
      url: s.url,
      method: "POST",
      headers: {},
      body: body(),
      timeoutMs: 2000,
      agent: agent(),
    });
    await readText(r);
    const enc = new TextEncoder();
    const want = Buffer.concat([
      enc.encode(text),
      Uint8Array.of(0x41),
      enc.encode(text.repeat(50_000)),
    ]);
    expect(received.equals(want)).toBe(true);
  });

  it("never sends URL userinfo (node would turn it into Authorization: Basic)", async () => {
    const s = await serve((req, res) => res.end(String(req.headers.authorization)));
    const r = await httpRequest({
      url: `http://u:secret-pw@127.0.0.1:${s.port}/`,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      agent: agent(),
    });
    expect(await readText(r)).toBe("undefined");
  });

  it("returns non-200 responses with their body", async () => {
    const s = await serve((_req, res) => {
      res.statusCode = 500;
      res.end("Code: 62. DB::Exception: boom");
    });
    const r = await httpRequest({
      url: s.url,
      method: "POST",
      headers: {},
      body: "x",
      timeoutMs: 2000,
      agent: agent(),
    });
    expect(r.status).toBe(500);
    expect(await readText(r)).toContain("Code: 62");
  });

  it("streams a 32 MiB body, pulled no faster than the server reads", async () => {
    const total = 32 * 1024 * 1024;
    const chunk = 64 * 1024;
    let received = 0;
    const s = await serve((req, res) => {
      // A slow reader: take what is there every few ms.
      req.pause();
      const timer = setInterval(() => {
        for (let c = req.read(); c !== null; c = req.read()) received += c.length;
      }, 2);
      req.on("end", () => {
        clearInterval(timer);
        res.end(String(received));
      });
    });
    let produced = 0;
    let maxAhead = 0;
    async function* body(): AsyncGenerator<Uint8Array> {
      while (produced < total) {
        maxAhead = Math.max(maxAhead, produced - received);
        produced += chunk;
        yield new Uint8Array(chunk);
      }
    }
    const r = await httpRequest({
      url: s.url,
      method: "POST",
      headers: {},
      body: body(),
      timeoutMs: 2000,
      agent: agent(),
    });
    expect(await readText(r)).toBe(String(total));
    // Kernel socket buffers plus Node's write buffer, never the whole body.
    expect(maxAhead).toBeLessThan(12 * 1024 * 1024);
  }, 30_000);

  it("rejects with the producer's error when the body iterable throws, and leaks nothing", async () => {
    const s = await serve((req, res) => {
      req.resume();
      req.on("end", () => res.end("ok"));
    });
    const boom = new Error("producer failed");
    async function* body(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(10);
      throw boom;
    }
    const e = await caught(
      httpRequest({
        url: s.url,
        method: "POST",
        headers: {},
        body: body(),
        timeoutMs: 2000,
        agent: agent(),
      }),
    );
    expect(e).toBe(boom);
    await until(() => s.open() === 0);
  });

  it("buffers a bounded amount for a slow consumer, then delivers everything in order", async () => {
    const chunk = 64 * 1024;
    const total = 96 * 1024 * 1024;
    const s = await serve((_req, res) => {
      let sent = 0;
      const pump = () => {
        while (sent < total) {
          const b = Buffer.alloc(chunk, (sent / chunk) % 251);
          sent += chunk;
          if (!res.write(b)) return void res.once("drain", pump);
        }
        res.end();
      };
      pump();
    });
    const r = (await httpRequest({
      url: s.url,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      agent: agent(),
    })) as Peeking;
    const it = r.chunks[Symbol.asyncIterator]();
    const first = await it.next();
    if (first.done) throw new Error("ended early");
    let maxChunk = first.value.length;
    await tick(400);
    expect(r.queuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024 + maxChunk);
    expect(r.queuedBytes).toBeGreaterThan(1024 * 1024);
    let n = first.value.length;
    let expected = 0;
    let pos = first.value.length;
    for (;;) {
      const x = await it.next();
      if (x.done) break;
      maxChunk = Math.max(maxChunk, x.value.length);
      // Every byte at stream offset p is floor(p / chunk) % 251.
      expected = Math.floor(pos / chunk) % 251;
      expect(x.value[0]).toBe(expected);
      pos += x.value.length;
      n += x.value.length;
      expect(r.queuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024 + maxChunk);
    }
    expect(n).toBe(total);
    expect(r.complete).toBe(true);
  }, 30_000);

  it("yields every byte of a body the server cuts off mid-chunk, then ends normally with complete false", async () => {
    const s = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" }); // chunked: no Content-Length
      res.write("first part,");
      setTimeout(() => {
        res.write("second part");
        setTimeout(() => res.socket?.destroy(), 20);
      }, 20);
    });
    const r = await httpRequest({
      url: s.url,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      agent: agent(),
    });
    expect(await readText(r)).toBe("first part,second part");
    expect(r.complete).toBe(false);
    await until(() => s.open() === 0);
  });

  it("times out connect + TLS against a server that never speaks", async () => {
    // Accepts and never speaks; reads (and drops) the ClientHello so it sees the client close.
    const server = net.createServer((sock) => sock.resume());
    const counts = track(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    const a = new https.Agent({ keepAlive: true });
    cleanups.push(() => a.destroy());
    const start = Date.now();
    const e = await caught(
      httpRequest({
        url: `https://127.0.0.1:${port}/`,
        method: "GET",
        headers: {},
        timeoutMs: 150,
        agent: a,
      }),
    );
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ETIMEDOUT");
    expect((e as ConnectionError).message).toContain(`127.0.0.1:${port}`);
    expect(Date.now() - start).toBeLessThan(1500);
    await until(() => counts.open() === 0);
  });

  it("does not time out a statement once the request is on a connected socket", async () => {
    const s = await serve((_req, res) => {
      setTimeout(() => res.end("late"), 300);
    });
    const r = await httpRequest({
      url: s.url,
      method: "POST",
      headers: {},
      body: "SELECT sleep(0.3)",
      timeoutMs: 100,
      agent: agent(),
    });
    expect(await readText(r)).toBe("late");
  });

  it("idleTimeoutMs: no response in time rejects with ConnectionError ETIMEDOUT and closes", async () => {
    const s = await serve(() => {}); // never responds
    const e = await caught(
      httpRequest({
        url: s.url,
        method: "POST",
        headers: {},
        body: "SELECT 1",
        timeoutMs: 2000,
        idleTimeoutMs: 100,
        agent: agent(),
      }),
    );
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ETIMEDOUT");
    await until(() => s.open() === 0);
  });

  it("idleTimeoutMs: a body that stalls ends chunks with ConnectionError ETIMEDOUT", async () => {
    const s = await serve((_req, res) => {
      res.write("some data"); // then stalls
    });
    const r = await httpRequest({
      url: s.url,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      idleTimeoutMs: 100,
      agent: agent(),
    });
    const e = await caught(readText(r));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ETIMEDOUT");
    expect(r.complete).toBe(false);
    await until(() => s.open() === 0);
  });

  it("idleTimeoutMs: data in time keeps it alive, and it ends with the response", async () => {
    const s = await serve((req, res) => {
      if (req.url === "/slow") {
        setTimeout(() => res.end("late"), 300);
        return;
      }
      res.write("a");
      setTimeout(() => res.write("b"), 60);
      setTimeout(() => res.end("c"), 120);
    });
    const a = agent();
    const r = await httpRequest({
      url: s.url,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      idleTimeoutMs: 100,
      agent: a,
    });
    expect(await readText(r)).toBe("abc");
    // The same socket, now without a limit.
    const late = await httpRequest({
      url: `${s.url}slow`,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      agent: a,
    });
    expect(await readText(late)).toBe("late");
    expect(s.accepted()).toBe(1);
  });

  it("gives ConnectionError ECONNREFUSED when nothing listens", async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((r) => server.close(() => r()));
    const e = await caught(
      httpRequest({
        url: `http://127.0.0.1:${port}/`,
        method: "GET",
        headers: {},
        timeoutMs: 2000,
        agent: agent(),
      }),
    );
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ECONNREFUSED");
  });

  it("rejects with the reason of an already-aborted signal", async () => {
    const s = await serve((_req, res) => res.end("x"));
    const reason = new Error("early");
    const e = await caught(
      httpRequest({
        url: s.url,
        method: "GET",
        headers: {},
        timeoutMs: 2000,
        signal: AbortSignal.abort(reason),
        agent: agent(),
      }),
    );
    expect(e).toBe(reason);
  });

  it("rejects with the abort reason before headers and closes the connection", async () => {
    const s = await serve(() => {}); // never responds
    const ac = new AbortController();
    const p = caught(
      httpRequest({
        url: s.url,
        method: "POST",
        headers: {},
        body: "SELECT 1",
        timeoutMs: 2000,
        signal: ac.signal,
        agent: agent(),
      }),
    );
    await until(() => s.open() === 1);
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await p).toBe(reason);
    await until(() => s.open() === 0);
  });

  it("ends chunks by throwing the abort reason mid-body and closes the connection", async () => {
    const s = await serve((_req, res) => {
      res.write("some data"); // then stalls
    });
    const ac = new AbortController();
    const r = await httpRequest({
      url: s.url,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      signal: ac.signal,
      agent: agent(),
    });
    const it = r.chunks[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.done).toBe(false);
    const pending = caught(it.next()); // waiting for data that never comes
    const reason = new Error("stop");
    ac.abort(reason);
    expect(await pending).toBe(reason);
    expect(await caught(it.next())).toBe(reason);
    expect(r.complete).toBe(false);
    await until(() => s.open() === 0);
  });

  it("reuses the keep-alive socket after a consumed body; return() destroys it", async () => {
    const s = await serve((_req, res) => res.end("hello"));
    const a = agent();
    const req = { url: s.url, method: "GET" as const, headers: {}, timeoutMs: 2000, agent: a };
    expect(await readText(await httpRequest(req))).toBe("hello");
    expect(await readText(await httpRequest(req))).toBe("hello");
    expect(s.accepted()).toBe(1);
    expect(s.open()).toBe(1); // idle in the agent

    const big = await serve((_req, res) => {
      res.write(Buffer.alloc(1024));
      // never ends
    });
    const r = await httpRequest({ ...req, url: big.url });
    const it = r.chunks[Symbol.asyncIterator]();
    expect((await it.next()).done).toBe(false);
    await it.return?.();
    expect(await it.next()).toEqual({ done: true, value: undefined });
    await until(() => big.open() === 0);
  });
});

describe("httpRequest TLS", () => {
  let key: string;
  let cert: string;

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "chconn-tls-"));
    try {
      execFileSync(
        "openssl",
        [
          ...[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "2",
            "-subj",
            "/CN=localhost",
          ],
          ...["-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")],
          ...["-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"],
        ],
        { stdio: "ignore" },
      );
      key = readFileSync(join(dir, "k.pem"), "utf8");
      cert = readFileSync(join(dir, "c.pem"), "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function serveTls(): Promise<number> {
    const server = https.createServer({ key, cert }, (_req, res) => res.end("secure"));
    server.on("tlsClientError", () => {});
    track(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return (server.address() as net.AddressInfo).port;
  }

  function tlsAgent(): https.Agent {
    const a = new https.Agent({ keepAlive: true });
    cleanups.push(() => a.destroy());
    return a;
  }

  it("rejects a self-signed certificate under default verification", async () => {
    const port = await serveTls();
    const e = await caught(
      httpRequest({
        url: `https://127.0.0.1:${port}/`,
        method: "GET",
        headers: {},
        timeoutMs: 2000,
        tls: true,
        agent: tlsAgent(),
      }),
    );
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toMatch(/SELF_SIGNED|UNABLE_TO_VERIFY/);
  });

  it("connects when the options trust the certificate, and verifies a hostname", async () => {
    const port = await serveTls();
    for (const host of ["127.0.0.1", "localhost"]) {
      const r = await httpRequest({
        url: `https://${host}:${port}/`,
        method: "GET",
        headers: {},
        timeoutMs: 2000,
        tls: { ca: cert },
        agent: tlsAgent(),
      });
      expect(await readText(r)).toBe("secure");
    }
  });

  it("uses a default keep-alive agent when none is given", async () => {
    const port = await serveTls();
    const r = await httpRequest({
      url: `https://127.0.0.1:${port}/`,
      method: "GET",
      headers: {},
      timeoutMs: 2000,
      tls: { ca: cert },
    });
    expect(await readText(r)).toBe("secure");
  });
});
