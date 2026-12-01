// Fails the build if the built package's declarations do not compile for a strict nodenext
// consumer without skipLibCheck (e.g. a declaration naming a member removed by stripInternal).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(".");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const dir = join(root, ".check-consumer");
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "node_modules"), { recursive: true });
// Resolve the package by name, as a consumer would, through its exports map.
mkdirSync(join(dir, "node_modules", pkg.name), { recursive: true });
for (const f of ["package.json"]) writeFileSync(join(dir, "node_modules", pkg.name, f), readFileSync(f));
const link = join(dir, "node_modules", pkg.name, "dist");
rmSync(link, { recursive: true, force: true });
execFileSync("ln", ["-s", join(root, "dist"), link]);

// One namespace import per entry point pulls every public declaration (and what they reference)
// into the check.
const src =
  `import type * as api from "${pkg.name}";\nexport type Api = typeof api;\n` +
  `import type * as compat from "${pkg.name}/compat";\nexport type Compat = typeof compat;\n`;
writeFileSync(join(dir, "consumer.ts"), src);
writeFileSync(join(dir, "consumer.cts"), src);
writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
try {
  execFileSync(
    join(root, "node_modules/.bin/tsc"),
    ["--ignoreConfig", "--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "esnext", "--types", "node", "--typeRoots", join(root, "node_modules/@types"), join(dir, "consumer.ts"), join(dir, "consumer.cts")],
    { stdio: "pipe", encoding: "utf8" },
  );
  console.log("check-consumer ok");
} catch (e) {
  console.error(`check-consumer: strict consumer failed to compile:\n${e.stdout}${e.stderr}`);
  process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
