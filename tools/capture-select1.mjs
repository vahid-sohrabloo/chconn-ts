// Captures the server's bytes for `SELECT 1` (no compression) after the handshake, at revision
// 54464, into testdata/tcp/select1-54464.bin. A local TCP proxy records server-to-client bytes
// while the built client (dist/) talks through it.
//
//   npm run build && node tools/capture-select1.mjs clickhouse://default@127.0.0.1:9000/default
import { writeFileSync } from "node:fs";
import net from "node:net";
import { connect, parseConnectionUrl } from "../dist/index.js";

const url = process.argv[2];
if (!url) {
  console.error("usage: node tools/capture-select1.mjs <clickhouse://... URL>");
  process.exit(2);
}
const target = parseConnectionUrl(url);

const received = [];
const proxy = net.createServer((client) => {
  const server = net.connect({ host: target.host, port: target.port });
  server.on("data", (c) => {
    received.push(Buffer.from(c));
    client.write(c);
  });
  client.on("data", (c) => server.write(c));
  client.on("close", () => server.destroy());
  server.on("close", () => client.destroy());
  client.on("error", () => {});
  server.on("error", () => {});
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const { port } = proxy.address();

const conn = await connect({ ...target, host: "127.0.0.1", port, compression: "none" });
if (conn.revision !== 54464) throw new Error(`negotiated revision ${conn.revision}, want 54464`);
const handshakeBytes = Buffer.concat(received).length; // the server hello
await conn.exec("SELECT 1");
await conn.close();
proxy.close();

const out = Buffer.concat(received).subarray(handshakeBytes);
const path = new URL("../testdata/tcp/select1-54464.bin", import.meta.url);
writeFileSync(path, out);
console.log(`wrote ${out.length} bytes (server ${conn.serverInfo.major}.${conn.serverInfo.minor}.${conn.serverInfo.patch})`);
