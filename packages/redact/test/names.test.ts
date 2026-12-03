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
  const lower = (s: string) => new Set(privateServerTerms(s).map((v) => v.toLowerCase()));

  it("lists every spelling to redact across the trace", () => {
    expect(lower("megabank-internal")).toEqual(
      new Set(["megabank-internal", "megabank_internal", "megabank internal", "megabankinternal"]),
    );
    expect(lower("MegabankInternal")).toEqual(
      new Set(["megabank-internal", "megabank_internal", "megabank internal", "megabankinternal"]),
    );
    const connector = lower("claude_ai_Megabank_Ledger");
    for (const v of ["megabank_ledger", "megabank-ledger", "megabank ledger", "megabankledger"])
      expect(connector.has(v), v).toBe(true);
    const plugin = lower("plugin_quillfeather_tools");
    for (const v of [
      "quillfeather_tools",
      "quillfeather tools",
      "quillfeathertools",
      "quillfeather",
    ])
      expect(plugin.has(v), v).toBe(true);
  });

  it("never registers a common word or tool name trace-wide", () => {
    for (const s of [
      "notes",
      "postgres-local",
      "context",
      "ref",
      "browser",
      "magic",
      "ledger",
      "browser-tools",
      "xcodebuild",
      "semgrep",
      "unity",
      "blender",
      "docs-search",
      "claude_ai_Ledger",
      "plugin_magic_tools",
    ])
      expect(privateServerTerms(s), s).toEqual([]);
  });

  it("knows well-known public servers and their -mcp spellings", () => {
    for (const s of [
      "ref",
      "context",
      "browser",
      "magic",
      "shadcn",
      "serena",
      "xcodebuild",
      "XcodeBuildMCP",
      "mermaid",
      "semgrep",
      "snyk",
      "unity",
      "blender",
      "posthog",
      "playwright-mcp",
      "mcp-server-git",
      "desktop-commander",
      "deepwiki",
    ])
      expect(isPublicMcpServer(s), s).toBe(true);
    expect(isPublicMcpServer("megabank-mcp")).toBe(false);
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
