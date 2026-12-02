import { defineConfig } from "tsdown";

// Same layout as apps/gateway: workspace packages ship TypeScript sources, so they are bundled;
// npm dependencies stay external and are installed as this app's dependencies.
export default defineConfig({
  entry: ["src/index.ts"],
  outDir: "dist",
  format: "esm",
  platform: "node",
  target: "node24",
  clean: true,
  // dist/index.js, not .mjs: the Railway start command runs dist/index.js.
  fixedExtension: false,
  sourcemap: true,
  dts: false,
  deps: {
    alwaysBundle: [/^@traces-host\//],
    neverBundle: ["pino", "postgres", "drizzle-orm", "zod"],
  },
});
