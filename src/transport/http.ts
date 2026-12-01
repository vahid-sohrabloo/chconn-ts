/// <reference types="node" />
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type tls from "node:tls";
import { ConnectionError } from "../errors.js";

export interface HttpRequestOptions {
  url: string;
  method: "GET" | "POST";
  headers: Headers | Record<string, string>;
  /** An AsyncIterable is pulled only as fast as the socket drains; strings are sent as UTF-8. */
  body?: AsyncIterable<Uint8Array | string> | Uint8Array | string;
  /**
   * Before the response headers, aborting rejects with the signal's reason; after them, `chunks`
   * throws the reason. Either way the request is destroyed.
   */
  signal?: AbortSignal;
  /**
   * Covers getting a connected socket: waiting for a pooled one, TCP connect and, for https, the
   * TLS handshake. Server work (a long query, a long insert body) is not timed; statements use
   * the AbortSignal. Infinity: no timer.
   */
  timeoutMs: number;
  /**
   * Once connected, no bytes either way for this long (request body and response body included)
   * fails the request with ConnectionError `ETIMEDOUT`: before the response headers it rejects;
   * after them `chunks` throws it. Ends with the response. 0 or absent: no limit.
   */
  idleTimeoutMs?: number;
  /** Extra TLS options for an https URL (`true` adds none). */
  tls?: boolean | tls.ConnectionOptions;
  /** Keep-alive agent shared by one target; a module-level keep-alive agent by default. */
  agent?: http.Agent;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Headers;
  /**
   * The body, in order. Chunks may be views into pooled Node Buffers. Every received chunk comes
   * before the end: when the connection drops before the body ends, `chunks` still ends normally
   * and `complete` stays false. Throws only the abort reason. `return()` destroys the request.
   * The caller must consume the body or call `return()`, so the socket is reused or closed.
   */
  readonly chunks: AsyncIterable<Uint8Array>;
  /** True once the whole HTTP message was received; false for a truncated body. */
  readonly complete: boolean;
}

const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;

const defaultHttpAgent = new http.Agent({ keepAlive: true });
const defaultHttpsAgent = new https.Agent({ keepAlive: true });

/** A keep-alive agent, opaque to the client; `destroy()` closes its sockets. */
export type HttpAgent = http.Agent;

/**
 * An agent of its own for one connection, so closing it closes its sockets. Idle sockets are
 * closed after `idleSocketTtlMs` (a busy socket is not affected); 0 disables keep-alive, so each
 * request has a socket of its own.
 */
export function createHttpAgent(secure: boolean, idleSocketTtlMs: number): HttpAgent {
  const Agent = (secure ? https : http).Agent;
  return idleSocketTtlMs === 0
    ? new Agent({ keepAlive: false })
    : new Agent({ keepAlive: true, timeout: idleSocketTtlMs });
}

const codeOf = (e: unknown, fallback: string): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : fallback;
};

/** Sends one HTTP request; resolves at the response headers. Internal to the client. */
export async function httpRequest(r: HttpRequestOptions): Promise<HttpResponse> {
  const signal = r.signal;
  signal?.throwIfAborted();
  const url = new URL(r.url);
  // Node sends URL userinfo as `Authorization: Basic`: credentials go only in headers.
  url.username = "";
  url.password = "";
  const secure = url.protocol === "https:";
  const label = `${url.hostname}:${url.port || (secure ? 443 : 80)}`;

  const headers: Record<string, string> = {};
  new Headers(r.headers).forEach((v, k) => {
    headers[k] = v;
  });
  const options: https.RequestOptions = {
    method: r.method,
    headers,
    agent: r.agent ?? (secure ? defaultHttpsAgent : defaultHttpAgent),
  };
  if (secure) {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!net.isIP(host)) options.servername = host;
    if (typeof r.tls === "object") Object.assign(options, r.tls);
  }
  const req = (secure ? https : http).request(url, options);

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      req.off("error", onError);
      req.off("response", onResponse);
      req.off("socket", onSocket);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.on("error", () => {});
      req.destroy();
      reject(err);
    };
    const onError = (e: Error) =>
      fail(
        new ConnectionError(`request to ${label} failed: ${e.message}`, codeOf(e, "ECONNERROR"), {
          cause: e,
        }),
      );
    const onAbort = () => fail(signal?.reason);
    const onSocket = (s: net.Socket) => {
      if (req.reusedSocket) return clearTimeout(timer);
      s.once(secure ? "secureConnect" : "connect", () => clearTimeout(timer));
    };
    let response: NodeResponse | undefined;
    const onIdle = () => {
      const err = new ConnectionError(
        `no data to or from ${label} for ${r.idleTimeoutMs}ms`,
        "ETIMEDOUT",
      );
      if (response === undefined) fail(err);
      else response.fail(err);
    };
    const onResponse = (res: http.IncomingMessage) => {
      if (settled) return void res.destroy();
      settled = true;
      cleanup();
      response = new NodeResponse(req, res, signal);
      resolve(response);
    };
    const timer =
      r.timeoutMs === Number.POSITIVE_INFINITY
        ? undefined
        : setTimeout(
            () =>
              fail(
                new ConnectionError(
                  `connection to ${label} timed out after ${r.timeoutMs}ms`,
                  "ETIMEDOUT",
                ),
              ),
            r.timeoutMs,
          );
    req.on("error", onError);
    // Node clears it when the response ends and the socket goes back to the agent.
    if (r.idleTimeoutMs) req.setTimeout(r.idleTimeoutMs, onIdle);
    req.once("response", onResponse);
    req.once("socket", onSocket);
    signal?.addEventListener("abort", onAbort, { once: true });

    const body = r.body;
    if (body === undefined || typeof body === "string" || body instanceof Uint8Array) {
      req.end(body);
    } else {
      // A producer error rejects with that error; after the response it cuts the body short.
      sendBody(req, body).catch((e: unknown) => (settled ? req.destroy() : fail(e)));
    }
  });
}

/** Writes an iterable body, pulling the next chunk only once the previous one drained. */
async function sendBody(
  req: http.ClientRequest,
  body: AsyncIterable<Uint8Array | string>,
): Promise<void> {
  for await (const c of body) {
    if (req.destroyed) return;
    if (!req.write(c)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          req.off("drain", done);
          req.off("close", done);
          resolve();
        };
        req.on("drain", done);
        req.on("close", done);
      });
    }
  }
  if (!req.destroyed) req.end();
}

interface Waiter {
  resolve(r: IteratorResult<Uint8Array>): void;
  reject(e: unknown): void;
}

class NodeResponse implements HttpResponse, AsyncIterableIterator<Uint8Array> {
  readonly status: number;
  readonly headers = new Headers();
  readonly chunks: AsyncIterable<Uint8Array> = this;
  private readonly queue: Uint8Array[] = [];
  private queued = 0;
  private waiters: Waiter[] = [];
  private paused = false;
  private ended = false;
  private aborted: { reason: unknown } | undefined;

  constructor(
    private readonly req: http.ClientRequest,
    private readonly res: http.IncomingMessage,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.status = res.statusCode ?? 0;
    const raw = res.rawHeaders;
    for (let i = 0; i + 1 < raw.length; i += 2) this.headers.append(raw[i] ?? "", raw[i + 1] ?? "");

    // Errors after the headers (a dropped connection) end the body; `complete` tells them apart.
    req.on("error", () => {});
    res.on("error", () => {});
    res.on("data", (c: Uint8Array) => {
      const w = this.waiters.shift();
      if (w) return w.resolve({ done: false, value: c });
      this.queue.push(c);
      this.queued += c.length;
      if (!this.paused && this.queued > HIGH_WATER) {
        this.paused = true;
        res.pause();
      }
    });
    const end = () => {
      this.ended = true;
      this.detach();
      this.settleWaiters();
    };
    res.on("end", end);
    res.on("close", end);
    signal?.addEventListener("abort", this.onAbort, { once: true });
  }

  private readonly onAbort = () => this.fail(this.signal?.reason);

  /** Drops the response; reads throw `reason`. After the end of the body: a no-op. */
  fail(reason: unknown): void {
    if (this.ended) return;
    this.aborted = { reason };
    this.destroy();
  }

  /** @internal Bytes received but not yet consumed (for tests). */
  get queuedBytes(): number {
    return this.queued;
  }

  get complete(): boolean {
    return this.res.complete && this.aborted === undefined;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this;
  }

  next(): Promise<IteratorResult<Uint8Array>> {
    if (this.aborted) return Promise.reject(this.aborted.reason);
    const c = this.queue.shift();
    if (c) {
      this.queued -= c.length;
      if (this.paused && this.queued < LOW_WATER) {
        this.paused = false;
        this.res.resume();
      }
      return Promise.resolve({ done: false, value: c });
    }
    if (this.ended) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    if (!this.ended) this.destroy();
    return Promise.resolve({ done: true, value: undefined });
  }

  /** Drops the body and the socket (a socket mid-body cannot go back to the agent). */
  private destroy(): void {
    this.queue.length = 0;
    this.queued = 0;
    this.ended = true;
    this.detach();
    this.res.destroy();
    this.req.destroy();
    this.settleWaiters();
  }

  private detach(): void {
    this.signal?.removeEventListener("abort", this.onAbort);
  }

  private settleWaiters(): void {
    for (const w of this.waiters.splice(0)) {
      if (this.aborted) w.reject(this.aborted.reason);
      else w.resolve({ done: true, value: undefined });
    }
  }
}
