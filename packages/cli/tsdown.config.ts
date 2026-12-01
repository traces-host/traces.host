import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: "esm",
  platform: "node",
  target: "node22",
  outDir: "dist",
  clean: true,
  dts: false,
  sourcemap: false,
  fixedExtension: false,
  banner: { js: "#!/usr/bin/env node" },
  deps: {
    // Real runtime deps (package.json dependencies) stay external; workspace packages
    // (@traces-host/*, devDependencies) and their pure-JS deps are bundled in.
    neverBundle: [
      // Native / optional: loaded lazily and allowed to be missing.
      "onnxruntime-node",
      "onnxruntime-web",
      "@huggingface/tokenizers",
      "@napi-rs/keyring",
      // Optional Ink devtools import (only used with DEV=true).
      "react-devtools-core",
    ],
    onlyBundle: false,
  },
  outputOptions: {
    // One file: the lazily imported TUI and NER code are inlined instead of split into chunks.
    codeSplitting: false,
  },
});
