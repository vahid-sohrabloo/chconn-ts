import { execFileSync } from "node:child_process";
import type { TestProject } from "vitest/node";
import { connect } from "../../src/client/connection.js";

declare module "vitest" {
  export interface ProvidedContext {
    /** URL of the ClickHouse server under test (may hold a password: never print it). */
    chUrl: string;
    /** HTTP URL of the same server, `http://user[:password]@host:port` (never print it). */
    chHttpUrl: string;
    /** The server's version, for the version rules in version-rules.ts. */
    chVersion: { major: number; minor: number };
  }
}

// CHCONN_TEST_IMAGE picks the server image (the CI matrix runs 25.8, 26.3 and 26.8).
const IMAGE = process.env.CHCONN_TEST_IMAGE || "clickhouse/clickhouse-server:26.8";
const READY_TIMEOUT_MS = 60_000;

function docker(args: string[]): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function waitReady(url: string): Promise<{ major: number; minor: number }> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const conn = await connect(url, { signal: AbortSignal.timeout(5_000) });
      try {
        await conn.ping();
        return { major: conn.serverInfo.major, minor: conn.serverInfo.minor };
      } finally {
        await conn.close();
      }
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(
    `ClickHouse did not become ready within ${READY_TIMEOUT_MS / 1000}s: ${(last as Error)?.message}`,
  );
}

async function waitHttpReady(url: string): Promise<void> {
  const u = new URL(url);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${u.protocol}//${u.host}/ping`, {
        signal: AbortSignal.timeout(5_000),
      });
      if ((await res.text()) === "Ok.\n") return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`ClickHouse HTTP did not become ready within ${READY_TIMEOUT_MS / 1000}s`);
}

export default async function setup(project: TestProject): Promise<(() => void) | undefined> {
  const given = process.env.CHCONN_TEST_URL;
  const givenHttp = process.env.CHCONN_TEST_HTTP_URL;
  if (given || givenHttp) {
    if (!given || !givenHttp) {
      throw new Error("set both CHCONN_TEST_URL and CHCONN_TEST_HTTP_URL, or neither");
    }
    const version = await waitReady(given);
    await waitHttpReady(givenHttp);
    project.provide("chVersion", version);
    project.provide("chUrl", given);
    project.provide("chHttpUrl", givenHttp);
    return undefined;
  }

  let id: string;
  try {
    id = docker([
      "run",
      "-d",
      "--rm",
      "-p",
      "127.0.0.1::9000",
      "-p",
      "127.0.0.1::8123",
      "-e",
      "CLICKHOUSE_SKIP_USER_SETUP=1",
      IMAGE,
    ]);
  } catch (e) {
    throw new Error(
      "Integration tests need a ClickHouse server: set CHCONN_TEST_URL and CHCONN_TEST_HTTP_URL " +
        `(e.g. clickhouse://default@127.0.0.1:9000/default and http://default@127.0.0.1:8123) or make Docker available to run ${IMAGE}. ` +
        `Docker failed: ${(e as Error).message}`,
    );
  }
  const teardown = () => {
    try {
      docker(["rm", "-f", id]);
    } catch {
      // --rm removes it once stopped anyway.
    }
  };
  try {
    const port = (inner: string) => {
      const mapped = docker(["port", id, inner]).split("\n")[0] ?? "";
      return mapped.slice(mapped.lastIndexOf(":") + 1);
    };
    const url = `clickhouse://default@127.0.0.1:${port("9000/tcp")}/default`;
    const httpUrl = `http://default@127.0.0.1:${port("8123/tcp")}`;
    const version = await waitReady(url);
    await waitHttpReady(httpUrl);
    project.provide("chVersion", version);
    project.provide("chUrl", url);
    project.provide("chHttpUrl", httpUrl);
  } catch (e) {
    teardown();
    throw e;
  }
  return teardown;
}
