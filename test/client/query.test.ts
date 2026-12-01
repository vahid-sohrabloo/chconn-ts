import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type { StatementChannel } from "../../src/client/channel.js";
import { QueryResult } from "../../src/client/query.js";
import { createColumn } from "../../src/columns/factory.js";
import { Block } from "../../src/format/block.js";
import type { ServerMessage } from "../../src/protocol/server-packets.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** Plays the connection side of a query: a header, `blocks` one-row data blocks, then end. */
class FakeConnection {
  sent = 0;
  ended: boolean[] = [];
  cancels = 0;
  private readonly header = Block.create(0, ["n"], [createColumn("UInt64")]);
  private readonly data = Block.create(1, ["n"], [createColumn("UInt64")]);

  constructor(private readonly blocks: number) {}

  next(): Promise<ServerMessage> {
    const i = this.sent++;
    if (i === 0) return Promise.resolve({ kind: "data", block: this.header });
    if (i <= this.blocks) return Promise.resolve({ kind: "data", block: this.data });
    return Promise.resolve({ kind: "end" });
  }

  endStatement(ok: boolean): void {
    this.ended.push(ok);
  }

  async cancelAndDrain(): Promise<void> {
    this.cancels++;
  }
}

const open = (fake: FakeConnection) => QueryResult.open(fake as unknown as StatementChannel, {});

describe("QueryResult", () => {
  it("keeps the heap flat across many messages", async () => {
    const n = 100_000;
    const fake = new FakeConnection(2 * n);
    const res = await open(fake);
    const it = res[Symbol.asyncIterator]();
    for (let i = 0; i < 1000; i++) await it.next(); // warm up
    gc();
    const base = process.memoryUsage().heapUsed;
    for (let i = 0; i < n; i++) await it.next();
    gc();
    const grown = process.memoryUsage().heapUsed - base;
    // A reaction kept per read (~260 B) would grow ~26 MB over 100k reads.
    expect(grown).toBeLessThan(4 * 1024 * 1024);
    await it.return?.();
  });

  it("return() before the first next() cancels the statement", async () => {
    const fake = new FakeConnection(5);
    const res = await open(fake);
    const it = res[Symbol.asyncIterator]();
    await it.return?.();
    expect(fake.cancels).toBe(1);
    expect(await it.next()).toEqual({ done: true, value: undefined });
  });

  it("return() after the end does not cancel", async () => {
    const fake = new FakeConnection(2);
    const res = await open(fake);
    const it = res[Symbol.asyncIterator]();
    while (!(await it.next()).done) {}
    await it.return?.();
    expect(fake.cancels).toBe(0);
    expect(fake.ended).toEqual([true]);
  });

  it("settles finished once the statement ends, not before", async () => {
    const fake = new FakeConnection(2);
    const res = await open(fake);
    let finished = false;
    void res.finished.then(() => {
      finished = true;
    });
    const it = res[Symbol.asyncIterator]();
    await it.next();
    expect(finished).toBe(false);
    while (!(await it.next()).done) {}
    expect(finished).toBe(true);
  });

  it("settles finished once a cancel has drained", async () => {
    const res = await open(new FakeConnection(5));
    await res.cancel();
    await res.finished;
  });

  it("exposes columns, totals, extremes and profileInfo read-only", async () => {
    const res = await open(new FakeConnection(0));
    expect(res.columns).toEqual([{ name: "n", type: "UInt64" }]);
    const r = res as unknown as Record<string, unknown>;
    for (const k of ["columns", "totals", "extremes", "profileInfo"]) {
      expect(() => {
        r[k] = 1;
      }).toThrow(TypeError);
    }
  });
});
