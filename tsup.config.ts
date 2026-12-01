import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", compat: "src/compat/index.ts" },
  format: ["esm", "cjs"],
  dts: false,
  clean: true,
  target: "node24",
  // Classes keep their names (`constructor.name`), as the official client's do: no `_ClickHouseError`.
  keepNames: true,
  // One core copy shared by both entry points in CJS too, so `instanceof` holds across them.
  splitting: true,
});
