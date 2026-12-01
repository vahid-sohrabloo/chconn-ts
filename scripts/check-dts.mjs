// Fails the build if internal members (tagged @internal, removed by stripInternal) reach the
// published declarations of the public API.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const INTERNAL =
  /\b(ByteReader|ByteWriter|readPrefix|writePrefix|appendDefault|truncate|decodeBlock|encodeBlock)\b|\b(decode|encode)\(/;
const leaks = [];
for (const dir of ["dist/types", "dist/types-cjs"]) {
  for (const sub of ["columns", "format"]) {
    for (const entry of readdirSync(join(dir, sub))) {
      if (entry.startsWith("stream-decoder.")) continue; // internal module, not re-exported
      const path = join(dir, sub, entry);
      readFileSync(path, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (!/^\s*(import|private) /.test(line) && INTERNAL.test(line)) {
            leaks.push(`${path}:${i + 1}: ${line.trim()}`);
          }
        });
    }
  }
  const block = readFileSync(join(dir, "format", `block.d.${dir.endsWith("cjs") ? "cts" : "ts"}`));
  if (!/private constructor\(\);/.test(block)) leaks.push(`${dir}/format/block: Block is constructible`);
}
// chconn/compat's declarations must not name the official client (a devDependency) or the
// compat layer's internals.
for (const dir of ["dist/types/compat", "dist/types-cjs/compat"]) {
  for (const entry of readdirSync(dir, { recursive: true })) {
    if (!/\.d\.c?ts$/.test(entry)) continue; // a subdirectory (render/)
    const path = join(dir, entry);
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        const code = !/^\s*(\/\*\*|\*|\/\/)/.test(line);
        if (code && /["']@clickhouse\/client|\b(resolveConfig|fromChconnError|serverTextOf|LogWriter|DefaultLogger)\b/.test(line)) {
          leaks.push(`${path}:${i + 1}: ${line.trim()}`);
        }
      });
  }
}
if (leaks.length > 0) {
  console.error(`check-dts: internal members in public declarations:\n${leaks.join("\n")}`);
  process.exit(1);
}
console.log("check-dts ok");
