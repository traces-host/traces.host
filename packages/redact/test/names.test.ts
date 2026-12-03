import { describe, expect, it } from "vitest";
import { compileHints } from "../src/detect/hints.js";
import {
  isPublicMcpServer,
  mcpServerSpan,
  modelDetections,
  normalizeModel,
  privateServerTerms,
} from "../src/detect/names.js";
import { Scanner } from "../src/scan.js";
import { emptyHints } from "../src/types.js";

describe("normalizeModel", () => {
  it("keeps only the public core of fine-tune, ARN and resource-name ids", () => {
    expect(normalizeModel("ft:gpt-4o-2024-08-06:acme-corp:triage:AbC123")).toBe(
      "ft:gpt-4o-2024-08-06",
    );
    expect(normalizeModel("ft:gpt-4o-2024-08-06:acme-corp::AbC123")).toBe("ft:gpt-4o-2024-08-06");
    expect(
      normalizeModel("arn:aws:bedrock:eu-west-1:123456789012:provisioned-model/acme-claude-prod"),
    ).toBe("acme-claude-prod");
    expect(
      normalizeModel(
        "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-3-haiku-20240307-v1:0",
      ),
    ).toBe("us-gov.anthropic.claude-3-haiku-20240307-v1:0");
    expect(
      normalizeModel(
        "projects/acme-4471/locations/europe-west4/publishers/google/models/gemini-2.5-flash",
      ),
    ).toBe("gemini-2.5-flash");
    expect(normalizeModel("accounts/acme/models/my-llama")).toBe("my-llama");
    expect(normalizeModel("vertex_ai/projects/p-1/locations/us/endpoints/9/models/x-1")).toBe(
      "x-1",
    );
  });

  it("leaves other ids as written", () => {
    for (const id of [
      "claude-opus-4-5-20251101",
      "openrouter/anthropic/claude-sonnet-4.5",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "accounts/fireworks/models/llama-v3p1-70b-instruct",
      "models/gemini-2.5-pro",
      "ft:gpt-3.5-turbo",
      "gpt-5.1-codex",
    ])
      expect(normalizeModel(id)).toBe(id);
  });
});

describe("MCP server names", () => {
  it("finds the server span", () => {
    expect(mcpServerSpan("mcp__acme__run")).toEqual({ start: 5, end: 9 });
    expect(mcpServerSpan("mcp__acme")).toEqual({ start: 5, end: 9 });
    expect(mcpServerSpan("mcp____run")).toBeNull();
    expect(mcpServerSpan("Bash")).toBeNull();
    expect(mcpServerSpan("acme__mcp__run")).toBeNull();
  });

  it("allows public servers, their claude.ai connectors and public plugin servers", () => {
    for (const s of [
      "github",
      "GitHub",
      "sequential-thinking",
      "sequential_thinking",
      "claude_ai_Slack",
      "claude_ai_Google_Drive",
      "plugin_playwright_playwright",
      "plugin_github_github",
    ])
      expect(isPublicMcpServer(s), s).toBe(true);
    for (const s of [
      "acme",
      "acme-github",
      "github-acme",
      "claude_ai_Acme",
      "plugin_acme_github",
      "plugin_github_acme",
      "plugin_github",
      "[REDACTED_MCP_SERVER_1]",
    ])
      expect(isPublicMcpServer(s), s).toBe(false);
  });
});

describe("private MCP server terms", () => {
  it("lists the spellings to redact across the trace", () => {
    expect(privateServerTerms("megabank-internal")).toEqual([
      "megabank-internal",
      "megabank_internal",
    ]);
    expect(privateServerTerms("claude_ai_Megabank_Ledger")).toEqual([
      "claude_ai_Megabank_Ledger",
      "claude-ai-Megabank-Ledger",
      "Megabank_Ledger",
      "Megabank-Ledger",
      "Megabank Ledger",
    ]);
    expect(privateServerTerms("plugin_quillfeather_tools")).toEqual([
      "plugin_quillfeather_tools",
      "plugin-quillfeather-tools",
      "quillfeather_tools",
      "quillfeather-tools",
      "quillfeather",
    ]);
    // Generic, common or technical names identify no one.
    expect(privateServerTerms("notes")).toEqual([]);
    expect(privateServerTerms("postgres-local")).toEqual([]);
  });
});

describe("model scan", () => {
  const scanner = new Scanner(compileHints(emptyHints()));

  it("finds nothing in common public model ids", () => {
    for (const id of [
      "claude-opus-4-5-20251101",
      "claude-sonnet-4-5@20250929",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "anthropic/claude-sonnet-4.5",
      "~anthropic/claude-sonnet-latest",
      "~x-ai/grok-latest",
      "gpt-5.1-codex-max",
      "o4-mini-2025-04-16",
      "gemini-2.5-pro-preview-06-05",
      "accounts/fireworks/models/llama-v3p1-70b-instruct",
      "deepseek-ai/DeepSeek-V3.1",
      "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8",
      "Qwen/Qwen3-Coder-480B-A35B-Instruct",
      "moonshotai/Kimi-K2-Instruct-0905",
    ])
      expect(scanner.scan(id, { model: true }).accepted, id).toEqual([]);
  });

  it("drops only the ~vendor/ alias hit", () => {
    const d = { rule: "tilde-user", start: 0, end: 7 };
    expect(modelDetections("~openai/gpt-mini-latest", [d])).toEqual([]);
    expect(modelDetections("~jmarlo/gpt-mini-latest", [d])).toEqual([d]);
    expect(scanner.scan("~jmarlow/model", { model: true }).accepted.length).toBe(1);
  });
});
