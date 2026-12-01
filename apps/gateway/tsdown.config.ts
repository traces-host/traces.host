import { defineConfig } from "tsdown";

// Workspace packages ship TypeScript sources, so they must be bundled. pino stays external and
// is installed as a gateway dependency (same layout as apps/worker).
export default defineConfig({
  entry: ["src/index.ts"],
  outDir: "dist",
  format: "esm",
  platform: "node",
  target: "node24",
  clean: true,
  // Emit dist/index.js (the package is "type": "module"), not tsdown's default .mjs: the
  // Railway start command and `pnpm start` both run dist/index.js.
  fixedExtension: false,
  sourcemap: true,
  dts: false,
  deps: {
    alwaysBundle: [/^@traces-host\//],
    neverBundle: ["pino"],
  },
});
