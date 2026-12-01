import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedRead } from "../../src/compat/shared-read.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";

const serverError = () =>
  new ClickHouseError({ code: 396, serverName: "DB::Exception", message: "limit", stackTrace: "" });

/** A read that settles when the test says so, and counts its calls. */
function controlled() {
  const calls: { resolve(v: string): void; reject(e: unknown): void }[] = [];
  const read = () =>
    new Promise<string>((resolve, reject) => {
      calls.push({ resolve, reject });
    });
  return { read, calls };
}

describe("SharedRead", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("concurrent callers share one read", async () => {
    const shared = new SharedRead<string>(1000);
    const { read, calls } = controlled();
    const a = shared.get(read);
    const b = shared.get(read);
    expect(calls).toHaveLength(1);
    calls[0]?.resolve("v");
    expect(await a).toBe("v");
    expect(await b).toBe("v");
    expect(await shared.get(read)).toBe("v");
    expect(calls).toHaveLength(1);
  });

  it("after a server error, reads again only once the retry interval has passed", async () => {
    const shared = new SharedRead<string>(1000);
    const { read, calls } = controlled();
    const error = serverError();
    const first = shared.get(read);
    calls[0]?.reject(error);
    await expect(first).rejects.toBe(error);
    vi.setSystemTime(999);
    expect(shared.due()).toBe(false);
    await expect(shared.get(read)).rejects.toBe(error);
    expect(calls).toHaveLength(1);
    vi.setSystemTime(1000);
    expect(shared.due()).toBe(true);
    const again = shared.get(read);
    expect(calls).toHaveLength(2);
    calls[1]?.resolve("v");
    expect(await again).toBe("v");
  });

  it("one caller's abort does not fail the others", async () => {
    const shared = new SharedRead<string>(1000);
    const { read, calls } = controlled();
    const abort = new AbortController();
    const a = shared.get(read, abort.signal);
    const b = shared.get(read);
    abort.abort();
    await expect(a).rejects.toThrow();
    calls[0]?.resolve("v");
    expect(await b).toBe("v");
    expect(calls).toHaveLength(1);
  });

  it("a failure that is not a server error is not kept: the next caller reads again", async () => {
    const shared = new SharedRead<string>(1000);
    const { read, calls } = controlled();
    const timeout = new Error("Timeout error.");
    const a = shared.get(read);
    const b = shared.get(read);
    calls[0]?.reject(timeout);
    await expect(a).rejects.toBe(timeout);
    // The waiter reads on its own instead of taking the other caller's failure.
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.resolve("v");
    expect(await b).toBe("v");
  });

  it("after another caller's failed read, waiters share one retry and do not retry again", async () => {
    const shared = new SharedRead<string>(1000);
    const { read, calls } = controlled();
    const first = new Error("first read timed out");
    const second = new Error("second read timed out");
    const results = [shared.get(read), shared.get(read), shared.get(read), shared.get(read)].map(
      (p) => p.catch((e: unknown) => e),
    );
    calls[0]?.reject(first);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]?.reject(second);
    // Each caller waited on at most two reads: the first, then the one retry.
    expect(await Promise.all(results)).toEqual([first, second, second, second]);
    expect(calls).toHaveLength(2);
  });

  it("a later caller does not get an earlier caller's timeout", async () => {
    const shared = new SharedRead<string>(1000);
    const { read, calls } = controlled();
    const timeout = new Error("Timeout error.");
    const a = shared.get(read);
    calls[0]?.reject(timeout);
    await expect(a).rejects.toBe(timeout);
    expect(shared.due()).toBe(true);
    const later = shared.get(read);
    calls[1]?.resolve("v");
    expect(await later).toBe("v");
  });

  it("tells the caller that starts a read which promise it started", async () => {
    const shared = new SharedRead<string>(1000);
    const { read, calls } = controlled();
    const started: Promise<string>[] = [];
    const a = shared.get(read, undefined, (p) => started.push(p));
    const b = shared.get(read, undefined, (p) => started.push(p));
    expect(started).toHaveLength(1);
    calls[0]?.resolve("v");
    expect(await started[0]).toBe("v");
    await Promise.all([a, b]);
  });
});
