import { defineConfig } from "tsdown";

/**
 * One self-contained ESM file for the Traces Code (OpenCode fork) host: every workspace package
 * is inlined, and nothing may be imported at runtime except Node built-ins.
 */
export default defineConfig({
  entry: { "agent-core": "src/index.ts" },
  format: "esm",
  platform: "node",
  target: "node22",
  outDir: "dist",
  clean: true,
  sourcemap: false,
  fixedExtension: false,
  dts: { tsc: { eager: true } },
  deps: {
    alwaysBundle: [/^@traces-host\//],
    onlyBundle: false,
    // Fails the build if anything else would be imported at runtime.
    onlyImport: [],
    dts: { alwaysBundle: [/^@traces-host\//] },
  },
  outputOptions: {
    codeSplitting: false,
  },
});
