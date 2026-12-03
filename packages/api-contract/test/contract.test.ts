import { describe, expect, it } from "vitest";
import {
  COLLECTION_NAME_RE,
  CollectionSummary,
  CreateExportRequest,
  CreateUploadRequest,
  collectionNameFromTitle,
  collectionPath,
  compareVersions,
  needsNerAcknowledgement,
  nerAcknowledgementReason,
  PublishRequest,
  parseCollectionRef,
  SearchQuery,
} from "../src/index.js";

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

describe("collection refs and names", () => {
  it("parses owner/name, /c/ paths, full URLs and ids", () => {
    expect(parseCollectionRef("ada/rust-evals")).toEqual({ owner: "ada", name: "rust-evals" });
    expect(parseCollectionRef("ada/Rust-Evals")).toEqual({ owner: "ada", name: "rust-evals" });
    expect(parseCollectionRef("/c/ada/rust-evals/traces")).toEqual({
      owner: "ada",
      name: "rust-evals",
    });
    expect(parseCollectionRef("https://traces.host/c/ada/rust-evals?x=1#y")).toEqual({
      owner: "ada",
      name: "rust-evals",
    });
    expect(parseCollectionRef("https://traces.host/c/c_AbCdEfGh1234")).toEqual({
      id: "c_AbCdEfGh1234",
    });
    expect(parseCollectionRef("c_AbCdEfGh1234")).toEqual({ id: "c_AbCdEfGh1234" });
    expect(parseCollectionRef("/c/c_AbCdEfGh1234")).toEqual({ id: "c_AbCdEfGh1234" });
    for (const bad of ["", "  ", "rust-evals", "/u/ada", "a/b/c", "https://traces.host/u/ada/x"])
      expect(parseCollectionRef(bad)).toBeNull();
  });

  it("derives valid names from titles", () => {
    expect(collectionNameFromTitle("Great Rust Refactors!")).toBe("great-rust-refactors");
    expect(collectionNameFromTitle("Café v2.0")).toBe("cafe-v2.0");
    expect(collectionNameFromTitle("--hello--")).toBe("hello");
    expect(collectionNameFromTitle("日本語")).toBe("");
    expect(collectionNameFromTitle("x".repeat(100))).toHaveLength(64);
    for (const t of ["Great Rust Refactors!", "Café v2.0", "a.b_c-d", "x".repeat(100)])
      expect(COLLECTION_NAME_RE.test(collectionNameFromTitle(t))).toBe(true);
    expect(collectionPath("ada", "rust-evals")).toBe("/c/ada/rust-evals");
  });

  it("keeps CollectionSummary compatible with older servers", () => {
    const old = CollectionSummary.parse({
      id: "c_1",
      title: "t",
      description: null,
      visibility: "public",
      owner: { id: "u", username: "u", displayName: null, avatarUrl: null, reputation: 0 },
      itemCount: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(old).toMatchObject({
      name: "",
      tags: [],
      likeCount: 0,
      role: null,
      publishedCount: null,
    });
    expect(
      CreateUploadRequest.safeParse({
        agent: "codex",
        sourceKeyHash: "a".repeat(64),
        sizeBytes: 1,
        sha256: "b".repeat(64),
        collectionId: "c_1",
      }).success,
    ).toBe(true);
  });
});

describe("nerAcknowledgementReason", () => {
  const flags = (...codes: string[]) => codes.map((code) => ({ code }));
  it("asks for the acknowledgement when name detection didn't run or ran on part of the trace", () => {
    expect(nerAcknowledgementReason(flags("ner_not_run"))).toBe("ner_not_run");
    expect(nerAcknowledgementReason(flags("ner_failed"))).toBe("ner_not_run");
    expect(nerAcknowledgementReason(flags("ner_budget_exceeded"))).toBe("ner_budget_exceeded");
    // Not running at all is the stronger reason.
    expect(nerAcknowledgementReason(flags("ner_budget_exceeded", "ner_failed"))).toBe(
      "ner_not_run",
    );
  });

  it("needs nothing when NER ran or was turned off on purpose", () => {
    expect(nerAcknowledgementReason([])).toBeNull();
    expect(nerAcknowledgementReason(flags("ner_disabled", "entropy"))).toBeNull();
    expect(needsNerAcknowledgement(flags("ner_disabled"))).toBe(false);
    expect(needsNerAcknowledgement(flags("ner_budget_exceeded"))).toBe(true);
  });

  it("keeps the acknowledgement optional in PublishRequest", () => {
    expect(PublishRequest.safeParse({ acceptCc0: true }).success).toBe(true);
    expect(PublishRequest.safeParse({ acceptCc0: true, acknowledgeNerNotRun: true }).success).toBe(
      true,
    );
    expect(PublishRequest.safeParse({ acceptCc0: true, acknowledgeNerNotRun: false }).success).toBe(
      false,
    );
  });
});
