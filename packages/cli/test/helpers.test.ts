import { NER_MODELS, strengthInfo } from "@traces-host/sdk";
import { describe, expect, it } from "vitest";
import { downloadQuestion } from "../src/commands/common.js";
import { fuzzyScore } from "../src/util/fuzzy.js";

describe("NER download prompt", () => {
  it("asks once for the strength's missing models, warning about the large model's memory", () => {
    const low = downloadQuestion(strengthInfo("low"), [NER_MODELS.small], null, "/m");
    expect(low).toContain("Download the low-strength local NER model bert-base-NER (~110 MB");
    expect(low).not.toContain("memory");

    const both = downloadQuestion(
      strengthInfo("high"),
      [NER_MODELS.small, NER_MODELS.large],
      null,
      "/m",
    );
    expect(both).toContain(
      "Download the high-strength local NER models bert-base-NER and openai/privacy-filter (~1060 MB",
    );
    expect(both).toContain("Together they find");
    expect(both).toContain("4 GB of memory");

    const onlyLarge = downloadQuestion(strengthInfo("high"), [NER_MODELS.large], 945_152_182, "/m");
    expect(onlyLarge).toContain(
      "High strength also needs the local NER model openai/privacy-filter. Download it (901.4 MB",
    );
    expect(onlyLarge).toContain("4 GB of memory");

    const onlySmall = downloadQuestion(strengthInfo("high"), [NER_MODELS.small], null, "/m");
    expect(onlySmall).not.toContain("memory");
  });
});

describe("fuzzyScore", () => {
  it("matches subsequences and prefers contiguous matches", () => {
    expect(fuzzyScore("rtry", "fix retry logic")).not.toBeNull();
    expect(fuzzyScore("xyz", "fix retry logic")).toBeNull();
    expect(fuzzyScore("retry", "fix retry logic")!).toBeGreaterThan(
      fuzzyScore("rtry", "fix retry logic")!,
    );
  });
});
