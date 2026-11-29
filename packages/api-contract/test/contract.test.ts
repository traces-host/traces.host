import { describe, expect, it } from "vitest";
import { CreateExportRequest, compareVersions, SearchQuery } from "../src/index.js";

describe("compareVersions", () => {
  it("handles prefixed and plain versions", () => {
    expect(compareVersions("redact@0.1.0", "0.2.0")).toBe(-1);
    expect(compareVersions("redact@1.0.0", "redact@1.0.0")).toBe(0);
    expect(compareVersions("v1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("0.1.0+server", "0.1.0")).toBe(0);
  });
});

describe("query parsing", () => {
  it("parses includeHidden strings correctly", () => {
    expect(SearchQuery.parse({ includeHidden: "false" }).includeHidden).toBe(false);
    expect(SearchQuery.parse({ includeHidden: "true" }).includeHidden).toBe(true);
  });
  it("splits csv filters and applies defaults", () => {
    const q = SearchQuery.parse({ agent: "codex,pi", limit: "10" });
    expect(q.agent).toEqual(["codex", "pi"]);
    expect(q.sort).toBe("hot");
    expect(q.limit).toBe(10);
  });
  it("requires a collection or a filter for exports", () => {
    expect(CreateExportRequest.safeParse({}).success).toBe(false);
    expect(
      CreateExportRequest.safeParse({ collectionId: "c_1", filter: { preset: "trusted" } }).success,
    ).toBe(true);
  });
});
