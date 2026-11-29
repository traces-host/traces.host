import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { bareVersion, CLI_VERSION, clientHeaderValue } from "../src/version.js";

describe("version", () => {
  it("matches package.json and formats the client header", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(CLI_VERSION).toBe(pkg.version);
    expect(clientHeaderValue()).toMatch(/^cli\/\d+\.\d+\.\d+ redact\/\d+\.\d+\.\d+$/);
    expect(bareVersion("redact@1.2.3")).toBe("1.2.3");
  });

  it("keeps workspace packages bundled and native modules external", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(Object.keys(pkg.dependencies).filter((d) => d.startsWith("@traces-host/"))).toEqual([]);
    expect(Object.keys(pkg.optionalDependencies)).toEqual(
      expect.arrayContaining(["onnxruntime-node", "@huggingface/tokenizers", "@napi-rs/keyring"]),
    );
  });
});
