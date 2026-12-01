import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ChconnError, ConnectionError } from "../../src/errors.js";
import { openTcp, type Transport } from "../../src/transport/tcp.js";

type Peeking = Transport & { readonly queuedBytes: number };

const servers: { close(): void }[] = [];
const transports: Transport[] = [];

afterEach(() => {
  for (const t of transports.splice(0)) t.close();
  for (const s of servers.splice(0)) s.close();
});

async function listen(
  onConn: (s: net.Socket) => void,
): Promise<{ port: number; sockets: net.Socket[] }> {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => {
    sockets.push(s);
    s.on("error", () => {});
    onConn(s);
  });
  servers.push({
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, sockets };
}

async function connect(port: number, extra: Partial<Parameters<typeof openTcp>[0]> = {}) {
  const t = await openTcp({ host: "127.0.0.1", port, connectTimeoutMs: 2000, ...extra });
  transports.push(t);
  return t;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected rejection");
}

async function readAll(t: Transport): Promise<number> {
  let n = 0;
  for await (const c of t.chunks) n += c.length;
  return n;
}

describe("openTcp", () => {
  it("round-trips bytes through an echo server", async () => {
    const { port } = await listen((s) => s.pipe(s));
    const t = await connect(port);
    expect(t.closed).toBe(false);
    expect(t.remoteAddress).toBe(`127.0.0.1:${port}`);
    await t.write(Uint8Array.of(1, 2, 3));
    const it = t.chunks[Symbol.asyncIterator]();
    let got = 0;
    while (got < 3) {
      const r = await it.next();
      if (r.done) throw new Error("ended early");
      got += r.value.length;
    }
    expect(got).toBe(3);
  });

  it("writes 32 MiB with backpressure and the server reads every byte", async () => {
    const total = 32 * 1024 * 1024;
    let received = 0;
    let finish = () => {};
    const done = new Promise<void>((r) => {
      finish = r;
    });
    const { port } = await listen((s) => {
      s.on("data", (c) => {
        received += c.length;
        if (received >= total) finish();
      });
    });
    const t = await connect(port);
    await t.write(new Uint8Array(total));
    await done;
    expect(received).toBe(total);
  });

  it("buffers a bounded amount for a slow consumer, then delivers everything in order", async () => {
    const chunk = 64 * 1024;
    const total = 96 * 1024 * 1024;
    const { port } = await listen((s) => {
      let sent = 0;
      const pump = () => {
        while (sent < total) {
          const b = Buffer.alloc(chunk, (sent / chunk) % 251);
          sent += chunk;
          if (!s.write(b)) return void s.once("drain", pump);
        }
        s.end();
      };
      pump();
    });
    const t = (await connect(port)) as Peeking;
    const it = t.chunks[Symbol.asyncIterator]();
    const first = await it.next();
    if (first.done) throw new Error("ended early");
    let maxChunk = first.value.length;
    await new Promise((r) => setTimeout(r, 400));
    expect(t.queuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024 + maxChunk);
    expect(t.queuedBytes).toBeGreaterThan(1024 * 1024); // it did buffer up to the high-water mark
    let n = first.value.length;
    for (;;) {
      const r = await it.next();
      if (r.done) break;
      maxChunk = Math.max(maxChunk, r.value.length);
      n += r.value.length;
      expect(t.queuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024 + maxChunk);
    }
    expect(n).toBe(total);
  });

  it("ends chunks when the server ends", async () => {
    const { port } = await listen((s) => s.end(Buffer.from("bye")));
    const t = await connect(port);
    expect(await readAll(t)).toBe(3);
  });

  it("serves a next() issued before data arrives, then ends", async () => {
    const { port, sockets } = await listen(() => {});
    const t = await connect(port);
    const it = t.chunks[Symbol.asyncIterator]();
    const pending = it.next();
    while (sockets.length === 0) await new Promise((r) => setTimeout(r, 5));
    sockets[0]?.write("hi");
    const r = await pending;
    expect(r.done).toBe(false);
    expect(Buffer.from(r.value as Uint8Array).toString()).toBe("hi");
    const end = it.next();
    sockets[0]?.end();
    expect((await end).done).toBe(true);
  });

  it("makes chunks throw ConnectionError on a server reset, now and on later reads", async () => {
    const { port } = await listen((s) => void setTimeout(() => s.resetAndDestroy(), 30));
    const t = await connect(port);
    const it = t.chunks[Symbol.asyncIterator]();
    const e = await caught(it.next());
    expect(e).toBeInstanceOf(ConnectionError);
    expect(e).toBeInstanceOf(ChconnError);
    expect((e as ConnectionError).code).toBe("ECONNRESET");
    expect((e as ConnectionError).message).toContain(`127.0.0.1:${port}`);
    expect(await caught(it.next())).toBeInstanceOf(ConnectionError);
    const w = await caught(t.write(Uint8Array.of(1)));
    expect(w).toBeInstanceOf(ConnectionError);
    expect(t.closed).toBe(true);
  });

  it("delivers data received before a reset ahead of the error", async () => {
    const { port } = await listen((s) => {
      s.write("abc", () => setTimeout(() => s.resetAndDestroy(), 20));
    });
    const t = await connect(port);
    const it = t.chunks[Symbol.asyncIterator]();
    await new Promise((r) => setTimeout(r, 100));
    const first = await it.next();
    expect(first.done).toBe(false);
    expect(await caught(it.next())).toBeInstanceOf(ConnectionError);
  });

  it("return() destroys the socket and resolves", async () => {
    const { port, sockets } = await listen(() => {});
    const t = await connect(port);
    const it = t.chunks[Symbol.asyncIterator]();
    const pending = it.next();
    expect((await it.return?.())?.done).toBe(true);
    expect((await pending).done).toBe(true);
    expect(t.closed).toBe(true);
    expect((await it.next()).done).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(sockets[0]?.destroyed).toBe(true);
  });

  it("return() drops queued chunks so the iterator is finished", async () => {
    const { port } = await listen((s) => s.write("queued"));
    const t = (await connect(port)) as Peeking;
    while (t.queuedBytes === 0) await new Promise((r) => setTimeout(r, 5));
    const it = t.chunks[Symbol.asyncIterator]();
    await it.return?.();
    expect(t.queuedBytes).toBe(0);
    expect((await it.next()).done).toBe(true);
  });

  it("rejects write after close with EPIPE", async () => {
    const { port } = await listen(() => {});
    const t = await connect(port);
    t.close();
    const e = await caught(t.write(Uint8Array.of(1)));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("EPIPE");
  });

  it("close() twice is safe and ends chunks", async () => {
    const { port } = await listen(() => {});
    const t = await connect(port);
    t.close();
    t.close();
    expect(t.closed).toBe(true);
    expect(await readAll(t)).toBe(0);
  });

  it("rejects ECONNREFUSED with the address in the message", async () => {
    const { port } = await listen(() => {});
    for (const s of servers.splice(0)) s.close();
    await new Promise((r) => setTimeout(r, 20));
    const e = await caught(openTcp({ host: "127.0.0.1", port, connectTimeoutMs: 2000 }));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ECONNREFUSED");
    expect((e as ConnectionError).message).toContain(`127.0.0.1:${port}`);
  });

  it("rejects with the abort reason when the signal is already aborted", async () => {
    const { port } = await listen(() => {});
    const reason = new Error("early");
    const e = await caught(connect(port, { signal: AbortSignal.abort(reason) }));
    expect(e).toBe(reason);
  });

  it("rejects with the abort reason when aborted during the TLS handshake", async () => {
    const { port } = await listen(() => {}); // accepts, never speaks
    const ac = new AbortController();
    const p = caught(connect(port, { tls: true, signal: ac.signal, connectTimeoutMs: 5000 }));
    const reason = new Error("stop");
    setTimeout(() => ac.abort(reason), 50);
    expect(await p).toBe(reason);
  });

  it("with connectTimeoutMs Infinity, sets no timer (waits until aborted)", async () => {
    const { port } = await listen(() => {}); // accepts, never speaks
    const ac = new AbortController();
    const p = caught(connect(port, { tls: true, signal: ac.signal, connectTimeoutMs: Infinity }));
    const reason = new Error("stop");
    setTimeout(() => ac.abort(reason), 100);
    expect(await p).toBe(reason);
  });

  it("times out the TLS handshake against a server that never speaks", async () => {
    const { port } = await listen(() => {});
    const start = Date.now();
    const e = await caught(connect(port, { tls: true, connectTimeoutMs: 150 }));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toBe("ETIMEDOUT");
    expect((e as ConnectionError).message).toContain(`127.0.0.1:${port}`);
    expect(Date.now() - start).toBeLessThan(1500);
  });
});

describe("openTcp TLS", () => {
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

  async function tlsEcho(): Promise<number> {
    const sockets: net.Socket[] = [];
    const server = tls.createServer({ key, cert }, (s) => {
      sockets.push(s);
      s.on("error", () => {});
      s.pipe(s);
    });
    server.on("tlsClientError", () => {});
    servers.push({
      close: () => {
        for (const s of sockets) s.destroy();
        server.close();
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return (server.address() as net.AddressInfo).port;
  }

  it("rejects a self-signed certificate under default verification", async () => {
    const port = await tlsEcho();
    const e = await caught(connect(port, { tls: true }));
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as ConnectionError).code).toMatch(/SELF_SIGNED|UNABLE_TO_VERIFY/);
  });

  it("connects and echoes when the options object trusts the certificate", async () => {
    const port = await tlsEcho();
    const t = await connect(port, { tls: { ca: cert } });
    await t.write(Uint8Array.of(7, 8));
    const r = await t.chunks[Symbol.asyncIterator]().next();
    expect(r.done).toBe(false);
    expect([...(r.value as Uint8Array)]).toEqual([7, 8]);
  });

  it("derives the servername from a hostname, so a name in the certificate verifies", async () => {
    const port = await tlsEcho();
    const t = await connect(port, { host: "localhost", tls: { ca: cert } });
    await t.write(Uint8Array.of(1));
    expect((await t.chunks[Symbol.asyncIterator]().next()).done).toBe(false);
  });
});
