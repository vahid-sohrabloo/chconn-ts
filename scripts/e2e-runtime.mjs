// End-to-end check of the built package under Node, Bun or Deno: one select and one columnar
// insert over TCP and over HTTP, and one chconn/compat query. Needs a running server:
// CHCONN_TEST_URL (clickhouse://…) and CHCONN_TEST_HTTP_URL (http://…). Prints `e2e ok`.
import { connect, StringColumn, UInt64Column } from "chconn";
import { ClickHouseLogLevel, createClient } from "chconn/compat";

const tcpUrl = process.env.CHCONN_TEST_URL;
const httpUrl = process.env.CHCONN_TEST_HTTP_URL;
if (!tcpUrl || !httpUrl) {
  console.error("e2e: set CHCONN_TEST_URL and CHCONN_TEST_HTTP_URL");
  process.exit(1);
}

const show = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));

function check(what, got, want) {
  if (show(got) !== show(want)) {
    console.error(`e2e: ${what}: got ${show(got)}, want ${show(want)}`);
    process.exit(1);
  }
}

for (const [transport, url] of [
  ["tcp", tcpUrl],
  ["http", httpUrl],
]) {
  const conn = await connect(url);
  try {
    let sum = 0n;
    for await (const block of await conn.query("SELECT number AS n FROM numbers(1000)")) {
      for (const v of block.column("n", UInt64Column).values) sum += v;
    }
    check(`${transport} select`, sum, 499500n);

    const table = `chconn_e2e_${transport}_${Date.now()}`;
    await conn.exec(`CREATE TABLE ${table} (id UInt64, s String) ENGINE = MergeTree ORDER BY id`);
    try {
      const id = new UInt64Column();
      const s = new StringColumn();
      for (const [i, v] of [
        [1n, "a"],
        [18446744073709551615n, "é😀"],
      ]) {
        id.append(i);
        s.append(v);
      }
      await conn.insert(`INSERT INTO ${table} VALUES`, { id, s });
      const rows = [];
      for await (const block of await conn.query(`SELECT id, s FROM ${table} ORDER BY id`)) {
        const ids = block.column("id", UInt64Column);
        const ss = block.column("s", StringColumn);
        for (let i = 0; i < block.rows; i++) rows.push([ids.at(i), ss.at(i)]);
      }
      check(`${transport} insert`, rows, [
        [1n, "a"],
        [18446744073709551615n, "é😀"],
      ]);
    } finally {
      await conn.exec(`DROP TABLE ${table}`);
    }
  } finally {
    await conn.close();
  }
}

const client = createClient({ url: httpUrl, log: { level: ClickHouseLogLevel.OFF } });
try {
  const rs = await client.query({
    query: "SELECT toUInt8(number) AS x FROM numbers(3)",
    format: "JSONEachRow",
  });
  check("compat query", await rs.json(), [{ x: 0 }, { x: 1 }, { x: 2 }]);
} finally {
  await client.close();
}

console.log("e2e ok");
