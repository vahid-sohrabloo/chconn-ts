// Feeds Native bytes written by the built package to a real `clickhouse local` and checks what it
// reads. Skips (exit 0) when ClickHouse is absent. CLICKHOUSE_LOCAL overrides the command, split on
// spaces, e.g. CLICKHOUSE_LOCAL="docker run --rm -i clickhouse/clickhouse-server:26.8 clickhouse".
import { spawnSync } from "node:child_process";
import { createColumn, NativeWriter } from "chconn";

const [cmd, ...prefix] = (process.env.CLICKHOUSE_LOCAL ?? "clickhouse").split(" ").filter(Boolean);

function block(rows) {
  const k = createColumn("LowCardinality(String)");
  const tags = createColumn("Array(LowCardinality(Nullable(String)))");
  for (const [kv, tv] of rows) {
    k.append(kv);
    tags.append(tv);
  }
  return { k, tags };
}

const chunks = [];
const writer = new NativeWriter({ write: (c) => void chunks.push(c) });
// A 0-row block with LowCardinality columns, then a 2-row block.
await writer.writeBlock(block([]));
await writer.writeBlock(
  block([
    ["a", ["x", null]],
    ["b", []],
  ]),
);
const input = Buffer.concat(chunks);

const res = spawnSync(
  cmd,
  [...prefix, "local", "--input-format", "Native", "-q", "SELECT * FROM table"],
  { input },
);
if (res.error?.code === "ENOENT") {
  console.log("clickhouse-native: skipped (clickhouse not found)");
  process.exit(0);
}
if (res.error) throw res.error;
const out = res.stdout.toString();
const want = "a\t['x',NULL]\nb\t[]\n";
if (res.status !== 0 || out !== want) {
  console.error(
    `clickhouse-native: status ${res.status}\n  want ${JSON.stringify(want)}\n  have ${JSON.stringify(out)}\n${res.stderr}`,
  );
  process.exit(1);
}
console.log("clickhouse-native ok");
