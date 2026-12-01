// Fails if `npm pack` would publish anything besides the build, the README, the license, the
// changelog and package.json, or would leave out one of those or an entry point (JS or types).
import { execFileSync } from "node:child_process";

const ALLOWED = /^(dist\/.+|README\.md|LICENSE|CHANGELOG\.md|package\.json)$/;
const REQUIRED = [
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "package.json",
  "dist/index.js",
  "dist/index.cjs",
  "dist/compat.js",
  "dist/compat.cjs",
  "dist/types/index.d.ts",
  "dist/types-cjs/index.d.cts",
  "dist/types/compat/index.d.ts",
  "dist/types-cjs/compat/index.d.cts",
];

const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { encoding: "utf8" }));
const files = pack.files.map((f) => f.path);
const stray = files.filter((f) => !ALLOWED.test(f));
const missing = REQUIRED.filter((f) => !files.includes(f));
for (const f of stray) console.error(`check-pack: not allowed in the package: ${f}`);
for (const f of missing) console.error(`check-pack: missing from the package: ${f}`);
if (stray.length > 0 || missing.length > 0) process.exit(1);
console.log(`check-pack: ${files.length} files, ${pack.size} bytes packed (${pack.name}@${pack.version})`);
