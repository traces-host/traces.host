import { defineConfig } from "tsdown";

// Workspace packages ship TypeScript sources, so they must be bundled. Native or
// runtime-loaded dependencies stay external and are installed as worker dependencies.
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
    neverBundle: ["onnxruntime-node", "pg-boss", "@huggingface/tokenizers", "pino"],
  },
});
