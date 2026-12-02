import { describe, expect, it } from "vitest";
import {
  addUsage,
  buildTrace,
  cleanAgentVersion,
  cleanImageMime,
  collectSearchText,
  emptyUsage,
  MAX_SHAPES,
  type Message,
  mapTraceStrings,
  parseTrace,
  toOpenAIChat,
  traceJsonSchema,
  truncateToolResults,
} from "../src/index.js";

const usage = (i: number, o: number) => ({ ...emptyUsage(), input_tokens: i, output_tokens: o });

const messages: Message[] = [
  { role: "user", content: [{ type: "text", text: "\n  Fix the flaky retry test\nmore detail" }] },
  {
    role: "assistant",
    model: "claude-opus-4-5",
    usage: usage(100, 20),
    content: [
      { type: "reasoning", form: "summary", text: "Probably a timer race." },
      { type: "text", text: "Looking." },
      {
        type: "tool_call",
        id: "c1",
        name: "Read",
        kind: "read",
        arguments: { file_path: "/workspace/project/src/http.ts" },
      },
      {
        type: "tool_call",
        id: "c2",
        name: "apply_patch",
        kind: "edit",
        arguments: { input: "*** Begin Patch\n*** Update File: lib/a.py\n" },
      },
    ],
  },
  {
    role: "tool",
    tool_call_id: "c1",
    name: "Read",
    is_error: false,
    content: [{ type: "text", text: "x".repeat(70_000) }],
  },
  {
    role: "tool",
    tool_call_id: "c2",
    name: "apply_patch",
    is_error: false,
    content: [{ type: "text", text: "ok" }],
  },
  {
    role: "assistant",
    model: "claude-opus-4-5",
    usage: usage(50, 10),
    content: [{ type: "text", text: "Done." }],
  },
  { role: "event", event: "compaction", content: [{ type: "compaction", text: "summary" }] },
];

const trace = buildTrace({
  agent: "claude-code",
  agentVersion: "2.1.0",
  parserVersion: "parsers@test",
  messages,
  subagents: [
    {
      id: "s1",
      parent_tool_call_id: "c1",
      agent_type: "explore",
      models: ["claude-haiku-4-5"],
      usage: null,
      messages: [
        {
          role: "assistant",
          model: "claude-haiku-4-5",
          usage: usage(5, 5),
          content: [{ type: "text", text: "sub" }],
        },
      ],
      subagents: [],
    },
  ],
  startedAt: "2026-11-20T15:02:11Z",
});

describe("buildTrace", () => {
  it("derives title, usage, models, stats and day-precision start", () => {
    expect(trace.title).toBe("Fix the flaky retry test");
    expect(trace.started_at).toBe("2026-11-20");
    expect(trace.usage.input_tokens).toBe(155);
    expect(trace.usage.output_tokens).toBe(35);
    expect(trace.usage.cache_read_tokens).toBeNull();
    expect(trace.models).toEqual(["claude-opus-4-5", "claude-haiku-4-5"]);
    expect(trace.stats.tool_calls).toBe(2);
    expect(trace.stats.turns).toBe(1);
    expect(trace.stats.tool_kinds).toEqual({ read: 1, edit: 1 });
    expect(trace.stats.languages.sort()).toEqual(["python", "typescript"]);
    expect(trace.tools.map((t) => t.name)).toEqual(["Read", "apply_patch"]);
  });

  it("validates against the schema", () => {
    const r = parseTrace(JSON.parse(JSON.stringify(trace)));
    expect(r.ok).toBe(true);
    expect(parseTrace({ ...trace, schema: "nope" }).ok).toBe(false);
  });
});

describe("usage", () => {
  it("keeps null when both sides are unknown", () => {
    const u = addUsage(emptyUsage(), { ...emptyUsage(), output_tokens: 3 });
    expect(u.input_tokens).toBeNull();
    expect(u.output_tokens).toBe(3);
  });

  it("sums estimated costs like reported costs, rounded to 1e-6", () => {
    const u = addUsage(
      { ...emptyUsage(), estimated_cost_usd: 0.1000004 },
      { ...emptyUsage(), estimated_cost_usd: 0.2 },
    );
    expect(u.estimated_cost_usd).toBe(0.3);
    expect(u.cost_usd).toBeNull();
  });

  it("accepts traces written before estimated_cost_usd existed (defaults to null)", () => {
    const old = JSON.parse(JSON.stringify(trace));
    delete old.usage.estimated_cost_usd;
    for (const m of old.messages) if (m.usage) delete m.usage.estimated_cost_usd;
    const r = parseTrace(old);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.trace.usage.estimated_cost_usd).toBeNull();
    const a = r.trace.messages.find((m) => m.role === "assistant");
    expect(a?.role === "assistant" && a.usage?.estimated_cost_usd).toBeNull();
  });
});

describe("walkers", () => {
  it("maps every free-text string with context, including tool args and results", () => {
    const fields = new Set<string>();
    const out = mapTraceStrings(trace, (v, ctx) => {
      fields.add(ctx.field);
      if (ctx.field === "tool_result") expect(ctx.toolCall?.id).toMatch(/^c\d$/);
      return v.replaceAll("workspace", "W");
    });
    expect(fields).toEqual(
      new Set([
        "title",
        "agent_version",
        "user_text",
        "model",
        "assistant_text",
        "reasoning",
        "tool_args",
        "tool_result",
        "compaction",
        "event_text",
      ]),
    );
    const call = out.messages[1]!.role === "assistant" ? out.messages[1]!.content[2] : null;
    expect(call && call.type === "tool_call" && call.arguments.file_path).toBe(
      "/W/project/src/http.ts",
    );
    // original untouched
    expect(JSON.stringify(trace)).toContain("/workspace/project");
  });

  it("maps argument keys and large integers, keeping numbers nothing changed", () => {
    const seen: string[] = [];
    const t = buildTrace({
      agent: "codex",
      agentVersion: null,
      parserVersion: "p",
      messages: [
        {
          role: "assistant",
          model: null,
          usage: null,
          content: [
            {
              type: "tool_call",
              id: "c1",
              name: "x",
              kind: "other",
              arguments: {
                "/home/ann/a": 1,
                "~/a": 2,
                nested: { "/home/ann/b": [4111111111111112, 123456, 1234567] },
                big: 2 ** 60,
                float: 12345678.5,
              },
            },
          ],
        },
      ],
    });
    const out = mapTraceStrings(t, (v, ctx) => {
      if (ctx.field !== "tool_args") return v;
      seen.push(`${ctx.argKey ? "key" : ctx.numeric ? "num" : "val"}:${ctx.argPath}:${v}`);
      if (ctx.argKey) return v.replace("/home/ann", "~");
      if (ctx.numeric && v === "4111111111111112") return "[REDACTED_CREDIT_CARD_1]";
      return v;
    });
    expect(seen).toEqual([
      "key:/home/ann/a:/home/ann/a",
      "key:~/a:~/a",
      "key:nested:nested",
      "key:nested./home/ann/b:/home/ann/b",
      "num:nested./home/ann/b[0]:4111111111111112",
      "num:nested./home/ann/b[2]:1234567",
      "key:big:big",
      `num:big:${(2n ** 60n).toString()}`,
      "key:float:float",
    ]);
    const call = out.messages[0]!.role === "assistant" ? out.messages[0]!.content[0] : null;
    expect(call?.type === "tool_call" && call.arguments).toEqual({
      "~/a": 1,
      "~/a#2": 2,
      nested: { "~/b": ["[REDACTED_CREDIT_CARD_1]", 123456, 1234567] },
      big: 2 ** 60,
      float: 12345678.5,
    });
  });

  it("keeps a literal __proto__ argument key as data", () => {
    const args = JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown>;
    const t = buildTrace({
      agent: "codex",
      agentVersion: null,
      parserVersion: "p",
      messages: [
        {
          role: "assistant",
          model: null,
          usage: null,
          content: [{ type: "tool_call", id: "c1", name: "x", kind: "other", arguments: args }],
        },
      ],
    });
    const out = mapTraceStrings(t, (v) => v);
    const call = out.messages[0]!.role === "assistant" ? out.messages[0]!.content[0] : null;
    expect(JSON.stringify(call?.type === "tool_call" && call.arguments)).toBe(
      '{"__proto__":{"x":1}}',
    );
  });

  it("truncates oversized tool results with a marker", () => {
    const t = truncateToolResults(trace, 1024);
    const m = t.messages[2]!;
    const text = m.role === "tool" && m.content[0]!.type === "text" ? m.content[0]!.text : "";
    expect(text.length).toBeLessThan(1200);
    expect(text).toMatch(/…\[truncated 68,976 bytes\]$/);
  });

  it("collects search text without tool output", () => {
    const s = collectSearchText(trace);
    expect(s.prompts).toHaveLength(1);
    expect(s.assistant.join(" ")).toContain("timer race");
    expect(s.assistant.join(" ")).not.toContain("xxxx");
  });
});

describe("metadata validators", () => {
  it("keeps version-shaped agent versions only", () => {
    for (const v of ["2.3.1", "0.46.0-alpha.3", "1.0.128+build.5", "1.2.3.4"])
      expect(cleanAgentVersion(v)).toBe(v);
    for (const v of ["2", "v2.3.1", "2.3.1 (jdoe's build)", "2.3.1/Users/jdoe", "", null])
      expect(cleanAgentVersion(v)).toBeNull();
    expect(cleanAgentVersion(`1.2.3-${"a".repeat(33)}`)).toBeNull();
  });

  it("keeps plain media types only", () => {
    expect(cleanImageMime("image/PNG")).toBe("image/png");
    expect(cleanImageMime("image/svg+xml")).toBe("image/svg+xml");
    for (const v of ["image/png; name=/Users/jdoe/a.png", "png", "image/", null])
      expect(cleanImageMime(v)).toBeNull();
  });
});

describe("converters", () => {
  it("produces openai-chat messages with tool calls", () => {
    const r = toOpenAIChat(trace, { includeReasoning: true });
    expect(r.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "assistant",
      "user",
    ]);
    const a = r.messages[1]!;
    expect(a.role === "assistant" && a.tool_calls?.length).toBe(2);
    expect(a.role === "assistant" && a.reasoning_content).toBe("Probably a timer race.");
  });

  it("emits a JSON Schema", () => {
    const s = traceJsonSchema();
    expect(s.$schema).toContain("2020-12");
    expect(JSON.stringify(s)).toContain("traces.host/v1");
  });
});

describe("idempotence", () => {
  it("does not re-truncate an already truncated result", () => {
    const once = truncateToolResults(trace, 1024);
    expect(truncateToolResults(once, 1024)).toEqual(once);
  });
});

describe("redaction shapes", () => {
  const withRedaction = (redaction: unknown) =>
    parseTrace({ ...JSON.parse(JSON.stringify(trace)), redaction });
  const base = { redactor_version: "redact@0.2.0", counts: { email: 1 }, passes: [] };

  it("keeps valid shapes and surrogate info through parsing", () => {
    const shapes = {
      "[REDACTED_EMAIL_1]": { kind: "email", local: "first.last", domain: "org", persona: 1 },
      "[REDACTED_PHONE_1]": { kind: "phone", cc: "1", mask: "+d (ddd) ddd-dddd" },
      "[REDACTED_SECRET_X_1]": { kind: "token", prefix: "ghp_", length: 40, charset: "b62" },
      "[REDACTED_SECRET_PRIVATE_KEY_1]": {
        kind: "pem",
        type: "PRIVATE KEY",
        lines: 4,
        escaped: true,
      },
    };
    const surrogates = {
      version: "surrogates@1",
      map: { "[REDACTED_EMAIL_1]": "a.b@example.com" },
    };
    const r = withRedaction({ ...base, shapes, surrogates });
    expect(r.ok && r.trace.redaction).toEqual({ ...base, shapes, surrogates });
  });

  it.each([
    ["unknown kind", { "[REDACTED_EMAIL_1]": { kind: "freeform", text: "jordan" } }],
    [
      "prefix outside the allowlist",
      { "[REDACTED_SECRET_1]": { kind: "token", prefix: "jordan-", length: 20, charset: "b62" } },
    ],
    [
      "mask carrying digits",
      { "[REDACTED_PHONE_1]": { kind: "phone", cc: "1", mask: "(415) ddd-dddd" } },
    ],
    ["pattern carrying letters", { "[REDACTED_DATE_1]": { kind: "pattern", mask: "Jordan" } }],
    ["key that is not a numbered placeholder", { "jordan@acme.io": { kind: "ip", version: 4 } }],
    [
      "oversized length",
      { "[REDACTED_SECRET_1]": { kind: "token", length: 5000, charset: "hex" } },
    ],
  ])("rejects %s", (_name, shapes) => {
    expect(withRedaction({ ...base, shapes }).ok).toBe(false);
  });

  it("caps the number of shapes", () => {
    const shapes: Record<string, unknown> = {};
    for (let i = 1; i <= MAX_SHAPES + 1; i++)
      shapes[`[REDACTED_IP_${i}]`] = { kind: "ip", version: 4 };
    expect(withRedaction({ ...base, shapes }).ok).toBe(false);
  });
});
