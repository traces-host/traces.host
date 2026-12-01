import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_CORE_VERSION, PARSER_VERSION } from "../src/version.js";

describe("version", () => {
  it("matches package.json", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
    expect(AGENT_CORE_VERSION).toBe(pkg.version);
    expect(PARSER_VERSION).toBe(`agent-core@${pkg.version}`);
  });
});
