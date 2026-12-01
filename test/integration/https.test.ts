import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { ConnectionError } from "../../src/errors.js";

const IMAGE = "clickhouse/clickhouse-server:26.8";
const READY_TIMEOUT_MS = 60_000;

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Enables the HTTPS interface with the mounted self-signed certificate. */
const CONFIG = `<clickhouse>
  <https_port>8443</https_port>
  <openSSL>
    <server>
      <certificateFile>/etc/clickhouse-server/certs/server.crt</certificateFile>
      <privateKeyFile>/etc/clickhouse-server/certs/server.key</privateKeyFile>
      <verificationMode>none</verificationMode>
      <loadDefaultCAFile>false</loadDefaultCAFile>
      <cacheSessions>true</cacheSessions>
      <disableProtocols>sslv2,sslv3</disableProtocols>
      <preferServerCiphers>true</preferServerCiphers>
    </server>
  </openSSL>
</clickhouse>
`;

const docker = (args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

describe("HTTPS (ClickHouse 26.8 with a self-signed certificate)", () => {
  let dir = "";
  let id = "";
  let port = "";
  let ca: Buffer;

  beforeAll(async () => {
    if (!hasOpenssl) return;
    dir = mkdtempSync(join(tmpdir(), "chconn-https-"));
    const certs = join(dir, "certs");
    mkdirSync(certs);
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
        "-keyout",
        join(certs, "server.key"),
        "-out",
        join(certs, "server.crt"),
      ],
      { stdio: "ignore" },
    );
    // The server runs as another user in the container: it must read the key (a test key only).
    chmodSync(dir, 0o755);
    chmodSync(certs, 0o755);
    chmodSync(join(certs, "server.key"), 0o644);
    writeFileSync(join(dir, "https.xml"), CONFIG, { mode: 0o644 });
    ca = readFileSync(join(certs, "server.crt"));
    id = docker([
      "run",
      "-d",
      "--rm",
      "-p",
      "127.0.0.1::8443",
      "-e",
      "CLICKHOUSE_SKIP_USER_SETUP=1",
      "-v",
      `${join(dir, "https.xml")}:/etc/clickhouse-server/config.d/https.xml:ro`,
      "-v",
      `${certs}:/etc/clickhouse-server/certs:ro`,
      IMAGE,
    ]);
    const mapped = docker(["port", id, "8443/tcp"]).split("\n")[0] ?? "";
    port = mapped.slice(mapped.lastIndexOf(":") + 1);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      try {
        const conn = await connect({
          transport: "http",
          host: "127.0.0.1",
          port: Number(port),
          tls: { ca },
          connectTimeoutMs: 5_000,
        });
        await conn.close();
        return;
      } catch (e) {
        if (Date.now() > deadline) {
          throw new Error(`the HTTPS server did not become ready: ${(e as Error).message}`);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  });

  afterAll(() => {
    if (id !== "") {
      try {
        docker(["rm", "-f", id]);
      } catch {
        // --rm removes it once stopped anyway.
      }
    }
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!hasOpenssl)(
    "connects over https:// with the certificate as tls.ca (skipped only when openssl is not installed)",
    async () => {
      const tlsConn = await connect({
        ...parseConnectionUrl(`https://default@127.0.0.1:${port}`),
        tls: { ca },
      });
      try {
        expect(tlsConn.serverInfo.major).toBe(26);
        const res = await tlsConn.query("SELECT 1 + 1 AS n");
        const got: unknown[] = [];
        for await (const b of res) got.push(b.columns[0]?.at(0));
        expect(got).toEqual([2]);
      } finally {
        await tlsConn.close();
      }
    },
  );

  it.skipIf(!hasOpenssl)(
    "rejects the self-signed certificate without tls.ca (skipped only when openssl is not installed)",
    async () => {
      const err = await connect(`https://default@127.0.0.1:${port}`).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectionError);
      expect((err as ConnectionError).code).toMatch(/SELF_SIGNED|UNABLE_TO_VERIFY|CERT/);
    },
  );
});
