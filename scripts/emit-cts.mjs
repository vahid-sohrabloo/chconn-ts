// Derives CommonJS declarations (dist/types-cjs/**/*.d.cts) from the ESM ones in dist/types,
// pointing relative specifiers at .cjs so a require() consumer never sees ESM-typed files.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const from = "dist/types";
const to = "dist/types-cjs";
rmSync(to, { recursive: true, force: true });
for (const entry of readdirSync(from, { recursive: true })) {
  if (!entry.endsWith(".d.ts")) continue;
  const text = readFileSync(join(from, entry), "utf8").replace(
    /(from\s+|import\()(["'])(\.{1,2}\/[^"']*)\.js\2/g,
    "$1$2$3.cjs$2",
  );
  const out = join(to, entry.replace(/\.d\.ts$/, ".d.cts"));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
}
