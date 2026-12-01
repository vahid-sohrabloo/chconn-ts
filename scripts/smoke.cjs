// Runs against the built package, required by name (self-reference). No test framework.
const { readFileSync } = require("node:fs");
const chconn = require("chconn");
const compat = require("chconn/compat");

const { NativeReader, NativeWriter, StringColumn, UInt64Column } = chconn;

const exported = JSON.stringify(Object.keys(chconn).sort());
if (exported !== JSON.stringify(JSON.parse(readFileSync("test/public-api.json", "utf8")).chconn)) {
  console.error("smoke: runtime exports differ from test/public-api.json");
  process.exit(1);
}

// Every exported class and function keeps its name (bundling must not rename it), and the compat
// ClickHouseError is named as @clickhouse/client's: constructor.name ClickHouseError, name Error.
for (const [entry, mod] of [
  ["chconn", chconn],
  ["chconn/compat", compat],
]) {
  for (const [key, value] of Object.entries(mod)) {
    if (typeof value === "function" && value.name !== key) {
      console.error(`smoke: ${entry} export ${key} is named ${value.name}`);
      process.exit(1);
    }
  }
}
const chErr = new compat.ClickHouseError({ message: "m", code: "1", type: "X" });
const coreErr = new chconn.PoolClosedError();
if (
  `${chErr.constructor.name} ${chErr.name} ${coreErr.constructor.name} ${coreErr.name}` !==
  "ClickHouseError Error PoolClosedError PoolClosedError"
) {
  console.error("smoke: error class names differ");
  process.exit(1);
}

async function main() {
  // Both entry points share one core: an error the compat layer throws is chconn's class.
  const closed = compat.createClient({
    url: "http://127.0.0.1:1",
    log: { level: compat.ClickHouseLogLevel.OFF },
  });
  await closed.close();
  const closedErr = await closed.command({ query: "SELECT 1" }).then(
    () => undefined,
    (e) => e,
  );
  if (!(closedErr instanceof chconn.PoolClosedError && closedErr instanceof chconn.ChconnError)) {
    console.error(`smoke: compat error is not chconn's PoolClosedError: ${closedErr}`);
    process.exit(1);
  }

  const ids = new UInt64Column();
  const names = new StringColumn();
  for (const [id, name] of [
    [1n, "alpha"],
    [18446744073709551615n, "beta"],
    [3n, ""],
  ]) {
    ids.append(id);
    names.append(name);
  }

  const chunks = [];
  await new NativeWriter({ write: (c) => void chunks.push(c) }).writeBlock({ id: ids, name: names });

  const got = [];
  for await (const block of new NativeReader(chunks)) {
    const id = block.column("id", UInt64Column);
    const name = block.column("name", StringColumn);
    for (let i = 0; i < block.rows; i++) got.push([String(id.at(i)), name.at(i)]);
  }

  const want = JSON.stringify([["1", "alpha"], ["18446744073709551615", "beta"], ["3", ""]]);
  if (JSON.stringify(got) !== want) {
    console.error(`smoke: mismatch\n  want ${want}\n  have ${JSON.stringify(got)}`);
    process.exit(1);
  }
  console.log("smoke ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
