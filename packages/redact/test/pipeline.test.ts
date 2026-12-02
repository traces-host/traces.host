import type { Message, Subagent } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import {
  applyManualRedactions,
  PLACEHOLDER_RE,
  REDACTOR_VERSION,
  redactTrace,
  verifyTrace,
} from "../src/index.js";
import { literalCheck } from "../src/verify-literal.js";
import { assistant, hints, rand, texts, tool, trace, user } from "./helpers.js";

const H = hints({
  usernames: ["jmarlow"],
  homeDirs: ["/Users/jmarlow"],
  projectRoot: "/Users/jmarlow/code/rocket",
  deny: ["Falcon"],
});
const ghToken = () => ["gh", "p_", rand(36)].join("");

describe("redactTrace", () => {
  it("redacts secrets consistently and records a summary", async () => {
    const tok = ghToken();
    const t = trace([
      user(`my token is ${tok}`),
      assistant(`Got it: ${tok}. Use /Users/jmarlow/code/rocket/src/a.ts`),
      ...tool("Bash", "shell", { command: "ls" }, `a.ts\n${tok}`),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client" });
    const out = texts(r.trace);
    expect(out.join("\n")).not.toContain(tok);
    const ph = out[0]!.replace("my token is ", "");
    expect(ph).toMatch(/^\[REDACTED_SECRET_[A-Z_]+_1\]$/);
    expect(out[1]).toBe(`Got it: ${ph}. Use /workspace/project/src/a.ts`);
    expect(out[2]).toBe(`a.ts\n${ph}`);
    expect(r.report.counts.secret).toBe(3);
    expect(r.report.counts.path).toBe(1);
    expect(r.blocked).toBe(false);
    expect(r.report.verification.passed).toBe(true);
    expect(r.trace.redaction).toEqual({
      redactor_version: REDACTOR_VERSION,
      counts: r.report.counts,
      passes: [`${REDACTOR_VERSION} (client)`],
      risk_flags: r.report.riskFlags,
      shapes: { [ph]: { kind: "token", prefix: "ghp_", length: 40, charset: "b62" } },
    });
    expect(r.report.shapes).toEqual(r.trace.redaction?.shapes);
    expect(r.report.riskFlags.map((f) => f.code)).toEqual(
      expect.arrayContaining(["secrets_found", "ner_not_run"]),
    );
  });

  it("flags a run without NER as ner_not_run (high) unless the user opted out", async () => {
    const t = trace([user("hello there")]);
    const missing = await redactTrace(t, { hints: H, mode: "client" });
    const flag = (r: typeof missing, code: string) =>
      r.report.riskFlags.find((f) => f.code === code);
    expect(flag(missing, "ner_not_run")).toMatchObject({ severity: "high" });
    expect(flag(missing, "ner_disabled")).toBeUndefined();
    expect(missing.trace.redaction?.risk_flags?.map((f) => f.code)).toContain("ner_not_run");
    const optedOut = await redactTrace(t, { hints: H, mode: "client", nerOptOut: true });
    expect(flag(optedOut, "ner_disabled")).toMatchObject({ severity: "info" });
    expect(flag(optedOut, "ner_not_run")).toBeUndefined();
  });

  it("merges prior counts and appends passes (server re-scan) without placeholder collisions", async () => {
    const a = ghToken();
    const b = ghToken();
    const first = await redactTrace(trace([user(`one ${a}`)]), { hints: H, mode: "client" });
    // A value the client missed shows up in the server pass.
    const withNew = { ...first.trace, messages: [...first.trace.messages, user(`two ${b}`)] };
    const second = await redactTrace(withNew, { hints: H, mode: "server" });
    const out = texts(second.trace);
    expect(out[0]).toBe(texts(first.trace)[0]);
    expect(out[1]).toMatch(/_2\]$/);
    expect(second.trace.redaction?.passes).toEqual([
      `${REDACTOR_VERSION} (client)`,
      `${REDACTOR_VERSION} (server)`,
    ]);
    expect(second.trace.redaction?.counts.secret).toBe(2);
  });

  it("suppresses sensitive file reads and flags them", async () => {
    const t = trace([
      ...tool(
        "Read",
        "read",
        { file_path: "/Users/jmarlow/code/rocket/.env" },
        "DB_URL=whatever\nMODE=prod",
      ),
      ...tool("Bash", "shell", { command: "printenv | sort" }, "HOME=/Users/jmarlow\nTERM=xterm"),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(texts(r.trace)).toEqual([
      "[REDACTED_FILE_CONTENT: .env]",
      "[REDACTED_FILE_CONTENT: env]",
    ]);
    expect(r.report.counts.file_content).toBe(2);
    expect(r.report.riskFlags.find((f) => f.code === "read_sensitive_file")).toMatchObject({
      severity: "high",
    });
    // The path argument itself is still rewritten.
    const call = r.trace.messages[0]!;
    expect(
      call.role === "assistant" &&
        call.content[0]!.type === "tool_call" &&
        call.content[0]!.arguments.file_path,
    ).toBe("/workspace/project/.env");
  });

  it("keeps identity hints out of the sensitive-file risk flag", async () => {
    const t = trace(
      tool("Read", "read", { file_path: "/Users/jmarlow/.ssh/jmarlow-laptop.pem" }, "-----"),
    );
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(texts(r.trace)).toEqual(["[REDACTED_FILE_CONTENT: file.pem]"]);
    const flag = r.trace.redaction?.risk_flags?.find((f) => f.code === "read_sensitive_file");
    expect(flag?.message).toBe("Output of sensitive files/commands was removed: file.pem");
    expect(JSON.stringify(r.trace.redaction)).not.toContain("jmarlow");
  });

  it("redacts file content written to sensitive files", async () => {
    const t = trace(tool("Write", "write", { file_path: ".env", content: "A=1\nB=2" }, "ok"));
    const r = await redactTrace(t, { hints: H, mode: "client" });
    const call = r.trace.messages[0]!;
    expect(
      call.role === "assistant" &&
        call.content[0]!.type === "tool_call" &&
        call.content[0]!.arguments.content,
    ).toBe("[REDACTED_FILE_CONTENT: .env]");
  });

  it("truncates tool results before detection and refreshes derived fields", async () => {
    const tok = ghToken();
    const big = `${"x".repeat(2000)}\n${tok}`;
    const r = await redactTrace(trace(tool("Bash", "shell", { command: "cat log" }, big)), {
      hints: H,
      mode: "client",
      maxToolResultBytes: 1000,
    });
    const out = texts(r.trace)[0]!;
    expect(out).toMatch(/…\[truncated [\d,]+ bytes\]$/);
    expect(out).not.toContain(tok);
    expect(r.report.riskFlags.some((f) => f.code === "tool_results_truncated")).toBe(true);
    expect(r.trace.stats.tool_calls).toBe(1);
  });

  it("re-keys tool call / subagent ids and redacts identity in tool names", async () => {
    const sub: Subagent = {
      id: "agent-uuid-1234",
      parent_tool_call_id: "toolu_abc",
      agent_type: "explore",
      models: [],
      usage: null,
      messages: tool("Read", "read", { file_path: "a" }, "x", "toolu_sub"),
      subagents: [],
    };
    const t = trace(
      [...tool("mcp__falcon-db__query", "mcp", { sql: "select 1" }, "1", "toolu_abc")],
      { subagents: [sub] },
    );
    const r = await redactTrace(t, { hints: H, mode: "client" });
    const [a, res] = r.trace.messages;
    expect(
      a!.role === "assistant" && a!.content[0]!.type === "tool_call" && a!.content[0]!.id,
    ).toBe("call_1");
    expect(
      a!.role === "assistant" && a!.content[0]!.type === "tool_call" && a!.content[0]!.name,
    ).toBe("mcp__[REDACTED_MCP_SERVER_1]__query");
    expect(res!.role === "tool" && res!.tool_call_id).toBe("call_1");
    expect(r.trace.subagents[0]!.id).toBe("agent_1");
    expect(r.trace.subagents[0]!.parent_tool_call_id).toBe("call_1");
    expect(r.trace.tools.map((x) => x.name)).toContain("mcp__[REDACTED_MCP_SERVER_1]__query");
  });

  it("replaces commit SHAs with consistent fake SHAs of equal length", async () => {
    const long = "3f9a1c2e4b5d6f708192a3b4c5d6e7f8091a2b3c";
    const t = trace([
      ...tool("Bash", "shell", { command: "git log -3 --format=%H" }, `${long}\n`),
      ...tool("Bash", "shell", { command: "git show --stat 3f9a1c2" }, `commit ${long}`),
      assistant(`Reverting commit 3f9a1c2 now.`),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client" });
    const [a, b, c] = texts(r.trace);
    const fake = a!.trim();
    expect(fake).toMatch(/^[0-9a-f]{40}$/);
    expect(fake).not.toBe(long);
    expect(b).toBe(`commit ${fake}`);
    expect(c).toBe(`Reverting commit ${fake.slice(0, 7)} now.`);
    const call = r.trace.messages[2]!;
    expect(
      call.role === "assistant" &&
        call.content[0]!.type === "tool_call" &&
        call.content[0]!.arguments.command,
    ).toBe(`git show --stat ${fake.slice(0, 7)}`);
    expect(r.report.counts.git_sha).toBe(4);
  });

  it("is idempotent on its own output (apart from re-faked SHAs)", async () => {
    const t = trace([
      user(`email maria@fastmail.com token ${ghToken()} at /Users/jmarlow/x and Falcon`),
      ...tool("Bash", "shell", { command: "cat notes" }, "call (415) 555-2671"),
    ]);
    const once = await redactTrace(t, { hints: H, mode: "client" });
    const twice = await redactTrace(once.trace, { hints: H, mode: "client" });
    expect(twice.trace.messages).toEqual(once.trace.messages);
    expect(twice.report.counts).toEqual({});
  });

  it("redacts and verifies argument keys and integer arguments", async () => {
    const tok = ghToken();
    const card = 4539578763621486;
    const t = trace(
      tool(
        "Write",
        "write",
        {
          file_path: ".env",
          content: "A=1",
          [tok]: "x",
          results: { "/Users/jmarlow/code/rocket/a.ts": 1, "/workspace/project/a.ts": 2 },
          payment: { card_number: card, amount_cents: 129_900 },
          phone: 4155552671,
          size: 2_147_483_648,
          created_at: 1_764_000_000_000,
        },
        "ok",
      ),
    );
    const r = await redactTrace(t, { hints: H, mode: "client" });
    const call = r.trace.messages[0]!;
    const args =
      call.role === "assistant" && call.content[0]!.type === "tool_call"
        ? call.content[0]!.arguments
        : {};
    const keys = Object.keys(args);
    expect(keys.some((k) => k.includes(tok))).toBe(false);
    expect(keys.find((k) => k.startsWith("[REDACTED_SECRET_"))).toBeDefined();
    // Keys are scanned, never replaced as file content (the .env write content still is).
    expect(args.content).toBe("[REDACTED_FILE_CONTENT: .env]");
    expect(args.file_path).toBe(".env");
    // Rewritten keys that collide keep the first and suffix the rest.
    expect(args.results).toEqual({ "/workspace/project/a.ts": 1, "/workspace/project/a.ts#2": 2 });
    expect(args.payment).toEqual({
      card_number: "[REDACTED_CREDIT_CARD_1]",
      amount_cents: 129_900,
    });
    expect(args.phone).toBe("[REDACTED_PHONE_1]");
    expect(args.size).toBe(2_147_483_648);
    expect(args.created_at).toBe(1_764_000_000_000);
    expect(r.report.counts.credit_card).toBe(1);
    expect(r.blocked).toBe(false);
  });

  it("scans text that only looks like a placeholder", async () => {
    const tok = ghToken();
    const pw = rand(14);
    const t = trace([
      user("see [REDACTED_PATH: /Users/jmarlow/acme] and [REDACTED_EMAIL_4]"),
      assistant(`[REDACTED_FILE_CONTENT: ${tok}]`),
      ...tool("Bash", "shell", { command: "cat cfg" }, `DB_PASSWORD="[REDACTED_SECRET_1]-${pw}"`),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client" });
    const [a, b, c] = texts(r.trace);
    expect(a).toBe("see [REDACTED_PATH: ~/acme] and [REDACTED_EMAIL_4]");
    expect(b).not.toContain(tok);
    expect(b).toMatch(/^\[REDACTED_FILE_CONTENT: \[REDACTED_SECRET_GITHUB_[A-Z_]+_1\]\]$/);
    expect(c).not.toContain(pw);
    expect(r.blocked).toBe(false);
    // Verification doesn't skip look-alikes either.
    const f = verifyTrace(trace([user(`[REDACTED_FILE_CONTENT: ${tok}]`)]), { hints: H });
    expect(f.map((x) => x.category)).toEqual(["secret"]);
  });

  it("re-redaction trusts numbered placeholders of earlier passes only", async () => {
    const once = await redactTrace(trace([user("mail maria@fastmail.com")]), {
      hints: H,
      mode: "client",
    });
    const spoof = "[REDACTED_NOTE: maria@fastmail.com]";
    const withSpoof = {
      ...once.trace,
      messages: [...once.trace.messages, user(spoof)],
    };
    const twice = await redactTrace(withSpoof, { hints: H, mode: "server" });
    // A new pass can't know which value was behind EMAIL_1, so numbering continues.
    expect(texts(twice.trace)).toEqual([
      "mail [REDACTED_EMAIL_1]",
      "[REDACTED_NOTE: [REDACTED_EMAIL_2]]",
    ]);
  });

  it("keeps agent_version and image types only in their expected shape, and scans them", async () => {
    const withMeta = (agentVersion: string, mime: string) => {
      const t = trace([user("hi")], { agentVersion });
      const m = t.messages[0]!;
      if (m.role === "user") m.content.push({ type: "image", omitted: true, mime });
      return t;
    };
    const a = await redactTrace(withMeta("2.3.1 (jmarlow's build)", "image/png; name=a"), {
      hints: H,
      mode: "client",
    });
    expect(a.trace.source.agent_version).toBeNull();
    expect(a.trace.messages[0]!.content[1]).toEqual({ type: "image", omitted: true, mime: null });
    const b = await redactTrace(withMeta("2.3.1-jmarlow.4", "image/PNG"), {
      hints: H,
      mode: "client",
    });
    expect(b.trace.source.agent_version).toBe("2.3.1-[REDACTED_USERNAME_1].4");
    expect(b.trace.messages[0]!.content[1]).toEqual({
      type: "image",
      omitted: true,
      mime: "image/png",
    });
    expect(b.blocked).toBe(false);
  });

  it("strips account parts of model ids and scans models fully", async () => {
    const tok = ghToken();
    const sub: Subagent = {
      id: "agent-1",
      parent_tool_call_id: null,
      agent_type: "explore",
      models: ["accounts/acme-corp/models/llama-v3p1-70b-instruct", `custom-${tok}`],
      usage: null,
      messages: [],
      subagents: [],
    };
    const withModel = (model: string): Message => ({
      role: "assistant",
      model,
      usage: null,
      content: [{ type: "text", text: "ok" }],
    });
    const t = trace(
      [
        withModel("ft:gpt-4o-mini-2024-07-18:acme-corp:support-bot:9xYzAbC1"),
        withModel(
          "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        ),
        withModel(
          "projects/acme-prod-4471/locations/us-central1/publishers/google/models/gemini-2.5-pro",
        ),
        withModel("accounts/fireworks/models/llama-v3p1-70b-instruct"),
        withModel("jmarlow-finetune-v2"),
        withModel("claude-opus-4-5-20251101"),
      ],
      { subagents: [sub] },
    );
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(r.trace.messages.map((m) => (m.role === "assistant" ? m.model : null))).toEqual([
      "ft:gpt-4o-mini-2024-07-18",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "gemini-2.5-pro",
      "accounts/fireworks/models/llama-v3p1-70b-instruct",
      "[REDACTED_USERNAME_1]-finetune-v2",
      "claude-opus-4-5-20251101",
    ]);
    expect(r.trace.models).toContain("ft:gpt-4o-mini-2024-07-18");
    expect(r.trace.subagents[0]!.models[0]).toBe("llama-v3p1-70b-instruct");
    expect(r.trace.subagents[0]!.models[1]).toMatch(/^(?:custom-)?\[REDACTED_/);
    expect(JSON.stringify(r.trace)).not.toContain(tok);
    expect(JSON.stringify(r.trace)).not.toMatch(/acme|123456789012|jmarlow/);
    expect(r.blocked).toBe(false);
  });

  it("keeps public MCP server names and redacts the rest", async () => {
    const t = trace([
      ...tool("mcp__github__create_issue", "mcp", { title: "x" }, "ok"),
      ...tool("mcp__claude_ai_Google_Drive__search", "mcp", { q: "x" }, "ok"),
      ...tool("mcp__plugin_playwright_playwright__browser_click", "mcp", {}, "ok"),
      ...tool("mcp__acme-billing__refund", "mcp", { id: "x" }, "ok"),
      ...tool("mcp__plugin_acme_github__list", "mcp", {}, "ok"),
      ...tool("mcp__ACME-billing__charge", "mcp", {}, "ok"),
      ...tool("mcp__falcon__falcon_query", "mcp", {}, "ok"),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(r.trace.tools.map((x) => x.name)).toEqual([
      "mcp__github__create_issue",
      "mcp__claude_ai_Google_Drive__search",
      "mcp__plugin_playwright_playwright__browser_click",
      "mcp__[REDACTED_MCP_SERVER_1]__refund",
      "mcp__[REDACTED_MCP_SERVER_2]__list",
      "mcp__[REDACTED_MCP_SERVER_1]__charge",
      "mcp__[REDACTED_MCP_SERVER_3]__[REDACTED_CUSTOM_1]_query",
    ]);
    const res = r.trace.messages[7]!;
    expect(res.role === "tool" && res.name).toBe("mcp__[REDACTED_MCP_SERVER_1]__refund");
    expect(r.trace.redaction!.counts.identity).toBe(8);
    expect(r.blocked).toBe(false);
  });

  it("emits only placeholders matched by PLACEHOLDER_RE", async () => {
    const t = trace([
      user(`a ${ghToken()} b maria@fastmail.com`),
      ...tool("Read", "read", { file_path: "id_rsa" }, "k"),
    ]);
    const r = await redactTrace(t, { hints: H, mode: "client" });
    const all = texts(r.trace).join("\n");
    const emitted = all.match(/\[REDACTED_[^\]]*\]/g) ?? [];
    expect(emitted.length).toBe(3);
    for (const p of emitted)
      expect(p.match(new RegExp(`^${PLACEHOLDER_RE.source}$`))).not.toBeNull();
  });
});

describe("verifyTrace", () => {
  it("reports remaining leaks with masked previews only", () => {
    const tok = ghToken();
    const f = verifyTrace(trace([user(`leak ${tok} and jmarlow`)]), { hints: H });
    expect(f.map((x) => x.category).sort()).toEqual(["identity", "secret", "username"]);
    for (const x of f) {
      expect(x.preview).not.toContain(tok);
      expect(x.preview).toMatch(/…\(\d+ chars\)$/);
    }
    expect(f.map((x) => x.field)).toEqual([
      "user_text",
      "user_text",
      "messages[0].content[0].text",
    ]);
  });

  it("blocks identity literals and home paths anywhere, independently of the scanner", () => {
    const t = trace([user("ok")]);
    const m = t.messages[0]!;
    if (m.role === "user")
      m.content.push({ type: "image", omitted: true, mime: "image/png; jmarlow" });
    const f = verifyTrace(t, { hints: H });
    expect(f).toEqual([
      {
        category: "identity",
        rule: "literal-username",
        field: "messages[0].content[1].mime",
        preview: "j…(7 chars)",
      },
    ]);
    // Anyone's home directory, not just the uploader's.
    const g = verifyTrace(trace([user("logs in /home/alice/app and /Users/Shared/x")]), {
      hints: H,
    });
    expect(g.map((x) => [x.rule, x.preview])).toEqual([["literal-home-path", "/h…(11 chars)"]]);
  });

  it("catches what a walker missed: an argument key left as it was", async () => {
    const r = await redactTrace(trace(tool("Task", "other", { notes: "x" }, "ok")), {
      hints: H,
      mode: "client",
    });
    expect(literalCheck(r.trace, H, new Set())).toEqual([]);
    // Simulates the walker skipping keys (as before R2): the scanner never sees the key.
    const call = r.trace.messages[0]!;
    if (call.role === "assistant" && call.content[0]!.type === "tool_call")
      call.content[0]!.arguments["/Users/jmarlow/code/rocket/a.ts"] = 1;
    const field = "messages[0].content[0].arguments./Use…(31 chars) (key)";
    expect(literalCheck(r.trace, H, new Set()).map((x) => [x.rule, x.field])).toEqual([
      ["literal-project-root", field],
      ["literal-home-dir", field],
      ["literal-username", field],
      ["literal-home-path", field],
    ]);
  });

  it("checks extra working directories and leaves none behind after redaction", async () => {
    const h = { ...H, extraRoots: ["/opt/builds/rocket-ci"] };
    const t = trace([user("built in /opt/builds/rocket-ci/out")]);
    expect(literalCheck(t, h, new Set()).map((x) => x.rule)).toEqual(["literal-project-root"]);
    const r = await redactTrace(t, { hints: h, mode: "client" });
    expect(texts(r.trace)).toEqual(["built in /workspace/project-2/out"]);
    expect(r.blocked).toBe(false);
  });

  it("doesn't block clean text that merely resembles identity details", () => {
    const hints2 = {
      ...H,
      usernames: ["admin", "claude"],
      homeDirs: ["/Users/admin"],
      allow: ["jmarlow-oss"],
    };
    const t = trace([
      user("admin panel at /home/runner/work/ and C:\\Users\\Public\\x"),
      user("jmarlowe and xjmarlow are other people; see jmarlow-oss"),
    ]);
    // Structural fields the redactor writes itself are not session text.
    expect(t.source.agent).toBe("claude-code");
    expect(literalCheck(t, hints2, new Set())).toEqual([]);
    // A common-word username is still checked in its home-directory form.
    expect(
      literalCheck(trace([user("cd /Users/admin/x")]), hints2, new Set()).map((x) => x.rule),
    ).toEqual(["literal-home-dir", "literal-home-path"]);
  });
});

describe("verifyTrace on keys and numbers", () => {
  it("blocks secrets left in argument keys and card numbers left in integers", () => {
    const tok = ghToken();
    const f = verifyTrace(
      trace(tool("Task", "other", { env: { [tok]: true }, card: 4539578763621486 }, "ok")),
      { hints: H },
    );
    expect(f.map((x) => [x.category, x.field])).toEqual([
      ["secret", "tool_args.env.ghp_…(40 chars) (key)"],
      ["credit_card", "tool_args.card"],
    ]);
    for (const x of f) expect(`${x.preview} ${x.field}`).not.toContain(tok);
  });
});

describe("verifyTrace on tool and model names", () => {
  it("flags private MCP servers and leaks in model ids", async () => {
    const tok = ghToken();
    const t = trace([
      ...tool("mcp__acme-billing__refund", "mcp", {}, "ok"),
      ...tool("mcp__github__create_issue", "mcp", {}, "ok"),
      {
        role: "assistant",
        model: tok,
        usage: null,
        content: [{ type: "text", text: "ok" }],
      },
    ]);
    const f = verifyTrace(t, { hints: H });
    expect(f.filter((x) => x.rule === "mcp-server-name").map((x) => x.field)).toEqual([
      "tool_name",
      "tool_name",
    ]);
    expect(f.some((x) => x.field === "model" && x.category === "secret")).toBe(true);
    expect(JSON.stringify(f)).not.toContain("acme-billing");
    const r = await redactTrace(t, { hints: H, mode: "client" });
    expect(r.blocked).toBe(false);
    expect(verifyTrace(r.trace, { hints: H })).toEqual([]);
  });
});

describe("applyManualRedactions", () => {
  it("replaces exact strings everywhere and bumps counts.manual", async () => {
    const r = await redactTrace(
      trace([
        user("Ship Apollo before Zeus"),
        assistant("Apollo is ready"),
        ...tool("Apollo_tool", "other", { q: "Apollo" }, "Zeus"),
      ]),
      { hints: H, mode: "client" },
    );
    const { trace: out, count } = applyManualRedactions(r.trace, ["Apollo", "Zeus", ""]);
    expect(count).toBe(7); // 4 texts, 1 argument, 2 tool-name occurrences
    expect(texts(out)).toEqual([
      "Ship [REDACTED_MANUAL_1] before [REDACTED_MANUAL_2]",
      "[REDACTED_MANUAL_1] is ready",
      "[REDACTED_MANUAL_2]",
    ]);
    expect(out.redaction?.counts.manual).toBe(7);
    expect(out.tools.map((x) => x.name)).toEqual(["[REDACTED_MANUAL_1]_tool"]);
    const again = applyManualRedactions(out, ["ready"]);
    expect(texts(again.trace)[1]).toBe("[REDACTED_MANUAL_1] is [REDACTED_MANUAL_3]");
    expect(applyManualRedactions(out, ["REDACTED"]).count).toBe(0);
  });

  it("replaces selections inside placeholder look-alikes", () => {
    const t = trace([user("[REDACTED_NOTE: Bob Stone] and [REDACTED_EMAIL_1]")]);
    const prior = {
      ...t,
      redaction: { redactor_version: REDACTOR_VERSION, counts: {}, passes: [] },
    };
    const { trace: out, count } = applyManualRedactions(prior, ["Bob Stone", "EMAIL"]);
    expect(count).toBe(1);
    expect(texts(out)).toEqual(["[REDACTED_NOTE: [REDACTED_MANUAL_1]] and [REDACTED_EMAIL_1]"]);
  });
});
