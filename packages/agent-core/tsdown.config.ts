import { defineConfig } from "tsdown";

/**
 * One self-contained ESM file for the Traces Code (OpenCode fork) host: every workspace package
 * and pure-JS dependency is inlined. Only the NER runtimes stay external; redact-ner imports them
 * lazily and treats a missing one as "NER unavailable".
 */
const EXTERNAL = ["onnxruntime-node", "onnxruntime-web", "@huggingface/tokenizers"];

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
    alwaysBundle: [/^@traces-host\//, "smol-toml"],
    neverBundle: EXTERNAL,
    onlyBundle: false,
    // Fails the build if anything else would be imported at runtime.
    onlyImport: EXTERNAL,
    dts: { alwaysBundle: [/^@traces-host\//] },
  },
  outputOptions: {
    codeSplitting: false,
  },
});
