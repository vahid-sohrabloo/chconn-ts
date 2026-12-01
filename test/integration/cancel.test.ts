import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { type ConnectOptions, parseConnectionUrl } from "../../src/client/config.js";
import { connect, type TcpConnection } from "../../src/client/connection.js";
import type { QueryResult } from "../../src/client/query.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import type { Block } from "../../src/format/block.js";
import type { Transport } from "../../src/transport/tcp.js";
import { TRANSPORTS, urlOf } from "./transports.js";
import { expectMidBodyError } from "./version-rules.js";

const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

async function one(conn: Connection, sql: string): Promise<unknown> {
  let v: unknown;
  for await (const b of await conn.query(sql)) v ??= b.columns[0]?.at(0);
  return v;
}

/** Collects every value of the first column; returns the block count too. */
async function firstColumn(res: QueryResult): Promise<{ values: unknown[]; blocks: number }> {
  const values: unknown[] = [];
  let blocks = 0;
  for await (const b of res) {
    blocks++;
    const c = b.columns[0];
    for (let i = 0; i < b.rows; i++) values.push(c?.at(i));
  }
  return { values, blocks };
}

/** The TCP connection's socket (an internal). */
const transportOf = (conn: Connection): Transport =>
  (conn as TcpConnection as unknown as { transport: Transport }).transport;

/** Records process-level unhandled rejections while `fn` runs, plus a grace period after it. */
async function noUnhandledRejections(fn: () => Promise<void>): Promise<void> {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await fn();
    // Let late rejections (the abandoned read, the socket close) surface.
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    process.off("unhandledRejection", listener);
  }
  expect(seen).toEqual([]);
}

const BIG = "SELECT number FROM numbers(1e9) SETTINGS max_block_size=1000";
const SMALL = "SELECT number FROM numbers(100000) SETTINGS max_block_size=1000";

describe.each(TRANSPORTS)(
  "cancel, exceptions and interleaved packets over %s (integration)",
  (transport) => {
    async function open(extra: ConnectOptions = {}): Promise<Connection> {
      const conn = await connect({ ...parseConnectionUrl(urlOf(transport)), ...extra });
      conns.push(conn);
      return conn;
    }

    it("Break after the first block returns within cancelTimeoutMs and the connection is reusable", async () => {
      const cancelTimeoutMs = 5000;
      const conn = await open({ cancelTimeoutMs });
      const res = await conn.query(BIG);
      let t0 = 0;
      for await (const b of res) {
        expect(b.rows).toBeGreaterThan(0);
        t0 = Date.now();
        break;
      }
      expect(Date.now() - t0).toBeLessThan(cancelTimeoutMs);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    });

    it("an abort mid-stream rejects with the reason and the connection is reusable", async () => {
      const conn = await open();
      const ac = new AbortController();
      const res = await conn.query(BIG, { signal: ac.signal });
      const reason = new Error("stop mid-stream");
      let blocks = 0;
      const err = await caught(
        (async () => {
          for await (const _ of res) {
            if (++blocks === 3) ac.abort(reason);
          }
        })(),
      );
      expect(err).toBe(reason);
      expect(blocks).toBeGreaterThanOrEqual(3);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    });

    it("an abort before the header arrives rejects query() with the reason; the connection is idle", async () => {
      const conn = await open();
      const ac = new AbortController();
      const reason = new Error("stop before header");
      // The scalar subquery runs during analysis, before the server sends the header block, so the
      // abort lands while query() waits for the header.
      const p = conn.query("SELECT (SELECT sleep(1)) AS s", { signal: ac.signal });
      setTimeout(() => ac.abort(reason), 50);
      expect(await caught(p)).toBe(reason);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    });

    // HTTP cancels by dropping the request: there is no Cancel packet to time out.
    it.runIf(transport === "tcp")(
      "cancel timeout: the socket is destroyed, the state is closed, no unhandled rejection",
      async () => {
        await noUnhandledRejections(async () => {
          const conn = await open({ cancelTimeoutMs: 1 });
          const res = await conn.query(
            "SELECT sleepEachRow(0.5) FROM numbers(10) SETTINGS max_block_size=1",
          );
          for await (const b of res) {
            expect(b.rows).toBe(1);
            break; // the server needs up to 0.5 s to notice the Cancel: far over 1 ms
          }
          expect(conn.state).toBe("closed");
          expect(transportOf(conn).closed).toBe(true);
        });
      },
    );

    // HTTP cancels by dropping the request: there is no Cancel packet to time out.
    it.runIf(transport === "tcp")(
      "cancel timeout via abort: query rejects with the reason, connection closed, no unhandled rejection",
      async () => {
        await noUnhandledRejections(async () => {
          const conn = await open({ cancelTimeoutMs: 1 });
          const ac = new AbortController();
          const reason = new Error("stop");
          const res = await conn.query(
            "SELECT sleepEachRow(0.5) FROM numbers(10) SETTINGS max_block_size=1",
            { signal: ac.signal },
          );
          const it = res[Symbol.asyncIterator]();
          expect((await it.next()).done).toBe(false);
          const pending = it.next(); // waits ~0.5 s for the next row
          ac.abort(reason);
          expect(await caught(pending)).toBe(reason);
          expect(conn.state).toBe("closed");
          expect(transportOf(conn).closed).toBe(true);
        });
      },
    );

    // HTTP cancels by dropping the request: there is no Cancel packet to time out.
    it.runIf(transport === "tcp")(
      "cancel timeout in exec(): rejects with the abort reason, connection closed, no unhandled rejection",
      async () => {
        await noUnhandledRejections(async () => {
          const conn = await open({ cancelTimeoutMs: 1 });
          const ac = new AbortController();
          const reason = new Error("stop exec");
          const p = conn.exec(
            "SELECT sleepEachRow(0.5) FROM numbers(10) SETTINGS max_block_size=1",
            {
              signal: ac.signal,
            },
          );
          setTimeout(() => ac.abort(reason), 100);
          expect(await caught(p)).toBe(reason);
          expect(conn.state).toBe("closed");
          expect(transportOf(conn).closed).toBe(true);
        });
      },
    );

    // OnLog and onProfileEvents are TCP-only; onProgress fires once over HTTP, at the end. It never fires mid-stream to abort.
    it.runIf(transport === "tcp")(
      "an aborted exec() of a large SELECT rejects with the reason and the connection is reusable",
      async () => {
        const conn = await open();
        const ac = new AbortController();
        const reason = new Error("stop exec");
        let progress = 0;
        const p = conn.exec(BIG, {
          signal: ac.signal,
          onProgress: () => {
            if (++progress === 3) ac.abort(reason);
          },
        });
        expect(await caught(p)).toBe(reason);
        expect(conn.state).toBe("idle");
        expect(await one(conn, "SELECT 1")).toBe(1);
      },
    );

    it("A mid-stream exception after some blocks rejects with code 395; the connection is reusable", async () => {
      const conn = await open();
      const res = await conn.query(
        "SELECT throwIf(number = 50000) FROM numbers(100000) SETTINGS max_block_size=1000, max_threads=1",
      );
      let rows = 0;
      const err = await caught(
        (async () => {
          for await (const b of res) rows += b.rows;
        })(),
      );
      if (transport === "http") expectMidBodyError(err);
      else {
        expect(err).toBeInstanceOf(ClickHouseError);
        expect((err as ClickHouseError).code).toBe(395);
      }
      expect(rows).toBeGreaterThan(0);
      expect(rows).toBeLessThanOrEqual(50000);
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    });

    it("In exec(): a mid-stream exception rejects with code 395; the connection is reusable", async () => {
      const conn = await open();
      const err = await caught(
        conn.exec(
          "SELECT throwIf(number = 50000) FROM numbers(100000) SETTINGS max_block_size=1000, max_threads=1",
        ),
      );
      if (transport === "http") expectMidBodyError(err);
      else {
        expect(err).toBeInstanceOf(ClickHouseError);
        expect((err as ClickHouseError).code).toBe(395);
      }
      expect(conn.state).toBe("idle");
      expect(await one(conn, "SELECT 1")).toBe(1);
    });

    for (const cb of ["onProgress", "onLog"] as const) {
      // OnLog is TCP-only; over HTTP onProgress fires once at the end, so the result must end.
      it.runIf(transport === "tcp" || cb === "onProgress")(
        `a throwing ${cb} rejects query() with its error; the connection is reusable`,
        async () => {
          const conn = await open();
          const boom = new Error(`${cb} failed`);
          // Logs (and maybe progress) arrive before the header: query() itself or the iteration rejects.
          const run = async () => {
            const res = await conn.query(transport === "tcp" ? BIG : SMALL, {
              settings: { send_logs_level: "trace" },
              [cb]: () => {
                throw boom;
              },
            });
            for await (const _ of res) {
              // drain
            }
          };
          expect(await caught(run())).toBe(boom);
          expect(conn.state).toBe("idle");
          expect(await one(conn, "SELECT 1")).toBe(1);
        },
      );

      // As above.
      it.runIf(transport === "tcp" || cb === "onProgress")(
        `a throwing ${cb} rejects exec() with its error; the connection is reusable`,
        async () => {
          const conn = await open();
          const boom = new Error(`${cb} failed`);
          const err = await caught(
            conn.exec(transport === "tcp" ? BIG : SMALL, {
              settings: { send_logs_level: "trace" },
              [cb]: () => {
                throw boom;
              },
            }),
          );
          expect(err).toBe(boom);
          expect(conn.state).toBe("idle");
          expect(await one(conn, "SELECT 1")).toBe(1);
        },
      );
    }

    for (const compression of ["lz4", "zstd", "none"] as const) {
      // Logs and profile events are TCP-only.
      it.runIf(transport === "tcp")(
        `Logs, profile events and progress interleave with data (compression ${compression})`,
        async () => {
          const conn = await open({ compression });
          const logs: Block[] = [];
          let events = 0;
          let progress = 0;
          const n = 100000;
          const res = await conn.query(
            `SELECT number FROM numbers(${n}) SETTINGS max_block_size=1000`,
            {
              settings: { send_logs_level: "trace", log_profile_events: 1 },
              onLog: (b) => logs.push(b),
              onProfileEvents: () => events++,
              onProgress: () => progress++,
            },
          );
          const { values, blocks } = await firstColumn(res);
          expect(blocks).toBeGreaterThan(1);
          expect(values).toHaveLength(n);
          for (let i = 0; i < n; i++) {
            if (values[i] !== BigInt(i)) throw new Error(`row ${i}: ${String(values[i])}`);
          }
          expect(logs.length).toBeGreaterThan(0);
          for (const b of logs) expect(b.names).toContain("text");
          expect(logs.some((b) => b.rows > 0 && typeof b.column("text").at(0) === "string")).toBe(
            true,
          );
          expect(events).toBeGreaterThan(0);
          expect(progress).toBeGreaterThan(0);
          expect(conn.state).toBe("idle");
          expect(await one(conn, "SELECT 1")).toBe(1);
        },
      );
    }
  },
);
