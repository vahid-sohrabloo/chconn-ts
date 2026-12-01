import { describe, expect, inject, it } from "vitest";
import { ClickHouseError, ClickHouseLogLevel, type PingResult } from "../../../src/compat/index.js";
import { compareJson, compat, official } from "./harness.js";

describe("compat harness", () => {
  it("official().ping() and compat('http').ping() both succeed", async () => {
    await using o = official();
    await using c = compat("http");
    expect(await o.ping()).toEqual({ success: true });
    expect(await c.ping()).toEqual({ success: true });
    expect(await o.ping({ select: true })).toEqual({ success: true });
    expect(await c.ping({ select: true })).toEqual({ success: true });
  });

  it("compat('tcp').ping() succeeds", async () => {
    await using c = compat("tcp");
    expect(await c.ping()).toEqual({ success: true });
    expect(await c.ping({ select: true })).toEqual({ success: true });
  });

  it("ping never throws: a refused connection is { success: false }", async () => {
    await using c = compat("http", { url: "http://127.0.0.1:1" });
    const r = await c.ping();
    expect(r.success).toBe(false);
    expect(r.success === false && r.error).toBeInstanceOf(Error);
  });

  // The reviewer's table: what the official ping does with a bad user or database.
  const bare = (key: "chHttpUrl" | "chUrl") => {
    const u = new URL(inject(key));
    return `${u.protocol}//${u.host}`;
  };
  const fields = (r: PingResult | { success: boolean; error?: unknown }) => {
    if (r.success) return { success: true };
    const e = (r as { error: Error & { code?: string; type?: string } }).error;
    return { success: false, message: e.message, code: e.code, type: e.type };
  };
  for (const [name, cfg] of [
    ["bad credentials", { username: "nobody_here", password: "x" }],
    ["unknown database", { database: "no_such_db" }],
  ] as const) {
    for (const select of [false, true]) {
      it(`HTTP ping({ select: ${select} }) with ${name} answers as the official client`, async () => {
        await using o = official({ url: bare("chHttpUrl"), ...cfg });
        await using c = compat("http", { url: bare("chHttpUrl"), ...cfg });
        const want = await o.ping({ select });
        const got = await c.ping({ select });
        expect(fields(got)).toEqual(fields(want));
        if (!got.success) expect(got.error).toBeInstanceOf(ClickHouseError);
      });
    }
  }

  it("the official answers: /ping checks nothing, SELECT checks only the credentials", async () => {
    const run = async (cfg: { username?: string; password?: string; database?: string }) => {
      await using c = compat("http", { url: bare("chHttpUrl"), ...cfg });
      return [fields(await c.ping()), fields(await c.ping({ select: true }))];
    };
    const [p1, s1] = await run({ username: "nobody_here", password: "x" });
    expect(p1).toEqual({ success: true });
    expect(s1).toMatchObject({ success: false, code: "516" });
    expect(await run({ database: "no_such_db" })).toEqual([{ success: true }, { success: true }]);
  });

  it("TCP ping fails with bad credentials or an unknown database (the documented difference)", async () => {
    for (const cfg of [{ username: "nobody_here", password: "x" }, { database: "no_such_db" }]) {
      await using c = compat("tcp", { url: bare("chUrl"), ...cfg });
      expect((await c.ping()).success).toBe(false);
      expect((await c.ping({ select: true })).success).toBe(false);
    }
  });

  it("ping does not inherit the client's session", async () => {
    await using c = compat("http", { session_id: crypto.randomUUID() });
    const results = await Promise.all([c.ping({ select: true }), c.ping({ select: true })]);
    expect(results).toEqual([{ success: true }, { success: true }]);
  });

  it("a failed ping is logged at WARN with its query_id", async () => {
    const warnings: { message: string; args?: Record<string, unknown> }[] = [];
    await using c = compat("http", {
      url: bare("chHttpUrl"),
      username: "nobody_here",
      password: "x",
      log: {
        level: ClickHouseLogLevel.WARN,
        LoggerClass: class {
          trace() {}
          debug() {}
          info() {}
          warn(p: { message: string; args?: Record<string, unknown> }) {
            warnings.push(p);
          }
          error() {}
        },
      },
    });
    await c.ping({ select: true, query_id: "q-ping-1" });
    expect(warnings).toEqual([
      expect.objectContaining({
        message: "Ping: HTTP request error.",
        args: { query_id: "q-ping-1" },
      }),
    ]);
  });

  it("compareJson ignores measured keys and checks key order", () => {
    compareJson({ a: 1, statistics: { elapsed: 1 } }, { a: 1, statistics: { elapsed: 2 } });
    expect(() => compareJson({ a: 1, b: 2 }, { b: 2, a: 1 })).toThrow();
    expect(() => compareJson({ a: 1 }, { a: 2 })).toThrow();
    compareJson({ a: 1, x: 1 }, { a: 1, x: 2 }, { ignore: ["x"] });
  });
});
