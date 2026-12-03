import type { SessionRef } from "@traces-host/parsers";
import type { RedactionReport } from "@traces-host/redact";
import type { DisplaySummary, PreparedTrace, UploadResult } from "@traces-host/sdk";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, publishBlockReason } from "../src/tui/App.js";
import { Confirm } from "../src/tui/Confirm.js";
import { splitPlaceholders } from "../src/tui/content.js";
import { Picker } from "../src/tui/Picker.js";
import { Review, type ReviewItem } from "../src/tui/Review.js";
import { ThemeProvider } from "../src/tui/theme.js";
import type { SessionRow, TuiDeps } from "../src/tui/types.js";
import { tick } from "./helpers.js";

const KEYS = {
  down: "\u001B[B",
  up: "\u001B[A",
  enter: "\r",
  esc: "\u001B",
  tab: "\t",
  backspace: "\u007F",
};
const NOW = Date.UTC(2026, 10, 28, 12);

function mkRef(i: number, agent: SessionRef["agent"] = "claude-code"): SessionRef {
  return {
    agent,
    sessionId: `sess-${String(i).padStart(4, "0")}`,
    path: `/x/${i}.jsonl`,
    projectPath: `/w/p${i}`,
    mtimeMs: NOW - (i + 1) * 3_600_000,
    sizeBytes: 100,
  };
}

function rowsFor(refs: SessionRef[]): SessionRow[] {
  return refs.map((ref) => ({ ref, key: `${ref.agent}:${ref.sessionId}`, state: "new" }));
}

function summary(title: string): DisplaySummary {
  return {
    title,
    project: "proj",
    startedAt: null,
    updatedAt: null,
    messageCount: 12,
    model: "claude-x",
    totalTokens: 12345,
  };
}

async function type(stdin: { write(s: string): void }, ...inputs: string[]) {
  for (const s of inputs) {
    stdin.write(s);
    await tick(5);
  }
  await tick(20);
}

function wrap(node: React.ReactElement) {
  return <ThemeProvider color={false}>{node}</ThemeProvider>;
}

afterEach(() => vi.restoreAllMocks());

describe("Picker", () => {
  function setup(n = 50) {
    const refs = Array.from({ length: n }, (_, i) =>
      mkRef(i, i % 5 === 0 ? "codex" : "claude-code"),
    );
    const rows = rowsFor(refs);
    const summaries = new Map<string, DisplaySummary>(
      rows.map((r, i) => [r.key, summary(i === 7 ? "fix flaky retry logic" : `task number ${i}`)]),
    );
    const selected = new Set<string>();
    const events: string[] = [];
    const props = {
      rows,
      summaries,
      width: 100,
      height: 15,
      loading: false,
      now: NOW,
      onToggle: (k: string) => {
        if (selected.has(k)) selected.delete(k);
        else selected.add(k);
        events.push(`toggle:${k}`);
      },
      onSetSelected: (keys: string[], on: boolean) => {
        for (const k of keys) on ? selected.add(k) : selected.delete(k);
        events.push(`all:${keys.length}:${on}`);
      },
      onContinue: (keys: string[]) => events.push(`continue:${keys.join(",")}`),
      onPreview: (r: SessionRef) => events.push(`preview:${r.sessionId}`),
      onQuit: () => events.push("quit"),
      onVisible: vi.fn(),
    };
    const ui = render(wrap(<Picker {...props} selected={selected} />));
    const rerender = () => ui.rerender(wrap(<Picker {...props} selected={new Set(selected)} />));
    return { ui, rows, events, selected, rerender, props };
  }

  it("renders a window of rows with columns and lazily requests visible summaries", () => {
    const { ui, props } = setup();
    const frame = ui.lastFrame()!;
    expect(frame).toContain("50 of 50 sessions");
    expect(frame).toContain("task number 0");
    expect(frame).not.toContain("task number 40");
    expect(frame).toMatch(/12\s+12k/);
    expect(props.onVisible).toHaveBeenCalled();
    const [visible] = props.onVisible.mock.calls[0]!;
    expect(visible.length).toBeLessThan(15);
  });

  it("moves with j/k/arrows, scrolls, toggles with space and continues with enter", async () => {
    const { ui, events, rows, rerender } = setup();
    await type(ui.stdin, "j", "j", KEYS.down, "k", " ");
    expect(events).toEqual([`toggle:${rows[2]!.key}`]);
    rerender();
    await tick(10);
    expect(ui.lastFrame()).toMatch(/☑ codex|☑ claude/);
    for (let i = 0; i < 20; i++) ui.stdin.write("j");
    await tick(30);
    expect(ui.lastFrame()).toContain("task number 22");
    await type(ui.stdin, KEYS.enter);
    expect(events.at(-1)).toBe(`continue:${rows[2]!.key}`);
    ui.unmount();
  });

  it("selects all visible rows with a and filters with / (fuzzy)", async () => {
    const { ui, events } = setup();
    await type(ui.stdin, "/", "r", "t", "r", "y");
    expect(ui.lastFrame()).toContain("/rtry");
    expect(ui.lastFrame()).toContain("fix flaky retry logic");
    expect(ui.lastFrame()).toContain("1 of 50 sessions");
    await type(ui.stdin, KEYS.enter, "a");
    expect(events.at(-1)).toBe("all:1:true");
    await type(ui.stdin, "p");
    expect(events.at(-1)).toBe("preview:sess-0007");
    await type(ui.stdin, KEYS.esc);
    expect(ui.lastFrame()).toContain("50 of 50 sessions");
    ui.unmount();
  });

  it("cycles the agent filter with tab and quits with q", async () => {
    const { ui, events } = setup();
    await type(ui.stdin, KEYS.tab);
    expect(ui.lastFrame()).toContain("agent: claude");
    expect(ui.lastFrame()).toContain("40 of 50");
    await type(ui.stdin, KEYS.tab);
    expect(ui.lastFrame()).toContain("agent: codex");
    expect(ui.lastFrame()).toContain("10 of 50");
    await type(ui.stdin, KEYS.tab, "q");
    expect(ui.lastFrame()).toContain("agent: all");
    expect(events.at(-1)).toBe("quit");
    ui.unmount();
  });

  it("stays responsive with thousands of rows (windowed rendering)", () => {
    const { ui } = setup(5000);
    const lines = ui.lastFrame()!.split("\n").length;
    expect(lines).toBeLessThanOrEqual(16);
    ui.unmount();
  });
});

function report(over: Partial<RedactionReport> = {}): RedactionReport {
  return {
    redactorVersion: "redact@0.1.0",
    mode: "client",
    counts: { path: 3, secret: 1 },
    riskFlags: [],
    verification: { passed: true, findings: [] },
    ner: { backend: null, bytesScanned: 0, skippedBytes: 0 },
    ...over,
  };
}

function prepared(
  ref: SessionRef,
  title: string,
  over: Partial<PreparedTrace> = {},
): PreparedTrace {
  return {
    ref,
    sessionKey: `${ref.agent}:${ref.sessionId}`,
    keyHash: "k".repeat(64),
    trace: {
      schema: "traces.host/v1",
      id: null,
      title,
      source: { agent: ref.agent, agent_version: null, parser_version: "parsers@0.1.0" },
      models: [],
      usage: {
        input_tokens: null,
        output_tokens: null,
        cache_read_tokens: null,
        cache_write_tokens: null,
        reasoning_tokens: null,
        cost_usd: null,
        estimated_cost_usd: null,
      },
      stats: {
        messages: 2,
        turns: 1,
        tool_calls: 0,
        duration_ms: null,
        languages: [],
        tool_kinds: {},
      },
      started_at: null,
      tools: [],
      messages: [
        { role: "user", content: [{ type: "text", text: "email [REDACTED_EMAIL_1] about it" }] },
        { role: "assistant", model: null, usage: null, content: [{ type: "text", text: "done" }] },
      ],
      subagents: [],
      redaction: null,
      license: "CC0-1.0",
    } as PreparedTrace["trace"],
    report: report(),
    blocked: false,
    json: "{}",
    contentSha256: "c",
    sourceSha256: "s",
    redactionFingerprint: "f".repeat(64),
    warnings: [],
    nerStatus: "loaded",
    nerOptOut: false,
    nerStrength: "low",
    ...over,
  };
}

describe("Review", () => {
  it("shows counts, risk flags and blocked traces; x excludes and enter continues", async () => {
    const refs = [mkRef(1), mkRef(2)];
    const rows = rowsFor(refs);
    const items: ReviewItem[] = [
      {
        row: rows[0]!,
        title: "a",
        status: "done",
        excluded: false,
        prepared: prepared(refs[0]!, "Good trace", {
          report: report({
            riskFlags: [
              { code: "env", severity: "high", message: "read .env (content suppressed)" },
            ],
          }),
        }),
      },
      {
        row: rows[1]!,
        title: "b",
        status: "done",
        excluded: false,
        prepared: prepared(refs[1]!, "Leaky trace", {
          blocked: true,
          report: report({
            verification: {
              passed: false,
              findings: [
                {
                  category: "secret",
                  rule: "aws-access-key",
                  field: "tool_result",
                  preview: "AKIA…(20 chars)",
                },
              ],
            },
          }),
        }),
      },
    ];
    const events: string[] = [];
    const ui = render(
      wrap(
        <Review
          items={items}
          width={100}
          height={30}
          onView={(i) => events.push(`view:${i}`)}
          onToggleExclude={(i) => events.push(`x:${i}`)}
          onContinue={() => events.push("continue")}
          onBack={() => events.push("back")}
          onQuit={() => events.push("quit")}
        />,
      ),
    );
    const f = ui.lastFrame()!;
    expect(f).toContain("1 of 2 ready to upload");
    expect(f).toContain("redacted: 3 path, 1 secret");
    expect(f).toContain("▲ read .env (content suppressed)");
    expect(f).toContain("BLOCKED");
    expect(f).toContain("secret (aws-access-key) survived in tool_result: AKIA…(20 chars)");
    await type(ui.stdin, "v", "x", KEYS.enter, KEYS.esc);
    expect(events).toEqual(["view:0", "x:0", "continue", "back"]);
    ui.unmount();
  });
});

describe("Confirm", () => {
  it("walks disclaimer → login → draft/publish toggle", async () => {
    const events: string[] = [];
    const base = {
      count: 2,
      login: { running: false, prompt: null, error: null },
      publish: false,
      onAcceptDisclaimer: () => events.push("accept"),
      onLogin: () => events.push("login"),
      onTogglePublish: () => events.push("toggle"),
      onStart: () => events.push("start"),
      onBack: () => events.push("back"),
      onQuit: () => events.push("quit"),
    };
    const ui = render(wrap(<Confirm {...base} needsDisclaimer loggedIn={false} />));
    expect(ui.lastFrame()).toContain("Use at your own risk");
    expect(ui.lastFrame()).toContain("CC0-1.0");
    await type(ui.stdin, "y");
    ui.rerender(wrap(<Confirm {...base} needsDisclaimer={false} loggedIn={false} />));
    await tick(10);
    expect(ui.lastFrame()).toContain("not logged in");
    await type(ui.stdin, "l");
    ui.rerender(
      wrap(
        <Confirm
          {...base}
          needsDisclaimer={false}
          loggedIn={false}
          login={{
            running: true,
            prompt: {
              userCode: "ABCD-EFGH",
              verificationUri: "https://x/device",
              verificationUriComplete: null,
              expiresInSec: 600,
            },
            error: null,
          }}
        />,
      ),
    );
    await tick(10);
    expect(ui.lastFrame()).toContain("ABCD-EFGH");
    ui.rerender(wrap(<Confirm {...base} needsDisclaimer={false} loggedIn />));
    await tick(10);
    expect(ui.lastFrame()).toContain("Upload 2 traces");
    expect(ui.lastFrame()).toContain("› Private draft");
    await type(ui.stdin, KEYS.tab);
    ui.rerender(wrap(<Confirm {...base} publish needsDisclaimer={false} loggedIn />));
    await tick(10);
    expect(ui.lastFrame()).toContain("› Publish now");
    await type(ui.stdin, KEYS.enter);
    expect(events).toEqual(["accept", "login", "toggle", "start"]);
    ui.unmount();
  });
});

describe("App flow", () => {
  it("picker → review → confirm (disclaimer, login) → upload → links", async () => {
    const refs = [mkRef(0), mkRef(1, "pi")];
    let loggedIn = false;
    let accepted = false;
    const uploaded: string[] = [];
    const deps: TuiDeps = {
      now: () => NOW,
      loadSessions: async () => refs,
      summarize: async (r) => summary(`title of ${r.sessionId}`),
      sessionState: () => "new",
      nerReadiness: async () => "needs-download",
      initRedaction: vi.fn(async () => {}),
      prepare: async (r) => prepared(r, `Redacted ${r.sessionId}`),
      isLoggedIn: async () => loggedIn,
      login: async (onPrompt) => {
        onPrompt({
          userCode: "WXYZ-0000",
          verificationUri: "https://x",
          verificationUriComplete: null,
          expiresInSec: 600,
        });
        loggedIn = true;
      },
      disclaimerAccepted: async () => accepted,
      acceptDisclaimer: async () => {
        accepted = true;
      },
      upload: async (p, publish, onProgress) => {
        onProgress({ phase: "upload", fraction: 0.5 });
        uploaded.push(`${p.ref.sessionId}:${publish}`);
        const r: UploadResult = {
          traceId: `t_${p.ref.sessionId}`,
          status: "draft",
          url: `https://traces.test/drafts/t_${p.ref.sessionId}`,
          isUpdate: false,
          timedOut: false,
          blocked: false,
          lastError: null,
          riskFlags: [],
        };
        return r;
      },
    };
    const ui = render(wrap(<App deps={deps} />));
    // Titles load asynchronously after the picker appears; poll rather than sleep (slow under load).
    await vi.waitFor(() => expect(ui.lastFrame()).toContain("title of sess-0000"), {
      timeout: 10_000,
    });
    await type(ui.stdin, " ", "j", " ", KEYS.enter);
    expect(ui.lastFrame()).toContain("Download the local NER model for low redaction strength?");
    expect(ui.lastFrame()).toContain("bert-base-NER");
    await type(ui.stdin, "n");
    expect(deps.initRedaction).toHaveBeenCalledWith(false, expect.any(Function));
    await tick(30);
    expect(ui.lastFrame()).toContain("2 of 2 ready to upload");
    await type(ui.stdin, "v");
    expect(ui.lastFrame()).toContain("[REDACTED_EMAIL_1]");
    await type(ui.stdin, "q", KEYS.enter);
    await tick(20);
    expect(ui.lastFrame()).toContain("Before your first upload");
    await type(ui.stdin, "y");
    expect(ui.lastFrame()).toContain("Log in to upload");
    await type(ui.stdin, "l");
    await tick(30);
    expect(ui.lastFrame()).toContain("Upload 2 traces");
    await type(ui.stdin, KEYS.enter);
    await tick(50);
    const f = ui.lastFrame()!;
    expect(f).toContain("Done");
    expect(f).toContain("draft ready for review: https://traces.test/drafts/t_sess-0000");
    expect(f).toContain("https://traces.test/drafts/t_sess-0001");
    expect(uploaded.sort()).toEqual(["sess-0000:false", "sess-0001:false"]);
    ui.unmount();
  });
});

describe("placeholder highlighting", () => {
  it("splits redacted text into placeholder segments", () => {
    expect(splitPlaceholders("a [REDACTED_EMAIL_1] b [REDACTED_FILE_CONTENT: .env]")).toEqual([
      { text: "a ", placeholder: false, start: 0 },
      { text: "[REDACTED_EMAIL_1]", placeholder: true, start: 2 },
      { text: " b ", placeholder: false, start: 20 },
      { text: "[REDACTED_FILE_CONTENT: .env]", placeholder: true, start: 23 },
    ]);
  });
});

describe("collections in the TUI", () => {
  const inbox = { id: "col_a", ref: "jdoe/inbox", title: "Inbox", role: "owner" as const };
  const team = { id: "col_b", ref: "ada/team", title: "Team", role: "contributor" as const };

  it("Confirm shows the target collection and cycles with c", async () => {
    const events: string[] = [];
    const base = {
      count: 1,
      login: { running: false, prompt: null, error: null },
      publish: false,
      needsDisclaimer: false,
      loggedIn: true,
      onAcceptDisclaimer: () => {},
      onLogin: () => {},
      onTogglePublish: () => events.push("toggle"),
      onStart: () => {},
      onBack: () => {},
      onQuit: () => {},
      onCycleCollection: () => events.push("cycle"),
    };
    const ui = render(wrap(<Confirm {...base} collection={null} collections={null} />));
    expect(ui.lastFrame()).toContain("Collection: none");
    expect(ui.lastFrame()).toContain("Loading your collections");
    ui.rerender(wrap(<Confirm {...base} collection={null} collections={[]} />));
    await tick(10);
    expect(ui.lastFrame()).toContain("No collections yet");
    expect(ui.lastFrame()).not.toContain("change collection");
    ui.rerender(wrap(<Confirm {...base} collection={team} collections={[inbox, team]} />));
    await tick(10);
    expect(ui.lastFrame()).toContain("Collection: ada/team · Team");
    expect(ui.lastFrame()).toContain("change collection");
    await type(ui.stdin, "c", KEYS.tab);
    expect(events).toEqual(["cycle", "toggle"]);
    ui.unmount();

    // Without collection props (older callers) nothing collection-related renders.
    const plain = render(wrap(<Confirm {...base} onCycleCollection={undefined} />));
    expect(plain.lastFrame()).not.toContain("Collection:");
    plain.unmount();
  });

  it("App preselects --collection, lets you switch, and uploads into the choice", async () => {
    const refs = [mkRef(0)];
    const uploadedInto: (string | null)[] = [];
    const deps: TuiDeps = {
      now: () => NOW,
      loadSessions: async () => refs,
      summarize: async (r) => summary(`title of ${r.sessionId}`),
      sessionState: () => "new",
      nerReadiness: async () => "off",
      initRedaction: vi.fn(async () => {}),
      prepare: async (r) => prepared(r, `Redacted ${r.sessionId}`),
      isLoggedIn: async () => true,
      login: async () => {},
      disclaimerAccepted: async () => true,
      acceptDisclaimer: async () => {},
      initialCollection: inbox,
      listCollections: vi.fn(async () => [team]),
      upload: async (p, _publish, _onProgress, collection) => {
        uploadedInto.push(collection?.id ?? null);
        return {
          traceId: `t_${p.ref.sessionId}`,
          status: "draft",
          url: `https://traces.test/drafts/t_${p.ref.sessionId}`,
          isUpdate: false,
          timedOut: false,
          blocked: false,
          lastError: null,
          riskFlags: [],
          collectionId: collection?.id ?? null,
        };
      },
    };
    const ui = render(wrap(<App deps={deps} />));
    await tick(200);
    await type(ui.stdin, " ", KEYS.enter);
    await tick(50);
    expect(ui.lastFrame()).toContain("1 of 1 ready to upload");
    await type(ui.stdin, KEYS.enter);
    await tick(30);
    expect(ui.lastFrame()).toContain("Collection: jdoe/inbox · Inbox");
    expect(deps.listCollections).toHaveBeenCalledTimes(1);
    // The preselected collection stays in the list: inbox → team → none → inbox.
    await type(ui.stdin, "c");
    expect(ui.lastFrame()).toContain("Collection: ada/team · Team");
    await type(ui.stdin, "c");
    expect(ui.lastFrame()).toContain("Collection: none");
    await type(ui.stdin, "c", "c");
    expect(ui.lastFrame()).toContain("Collection: ada/team");
    await type(ui.stdin, KEYS.enter);
    await tick(50);
    expect(uploadedInto).toEqual(["col_b"]);
    expect(ui.lastFrame()).toContain("added to ada/team");
    ui.unmount();
  });
});

describe("Terms acceptance in the TUI", () => {
  const links = {
    terms: "https://traces.test/terms",
    disclaimer: "https://traces.test/disclaimer",
    privacy: "https://traces.test/privacy",
    account: "https://traces.test/settings/account",
  };

  function termsDeps(termsToAccept: TuiDeps["termsToAccept"]) {
    const uploaded: string[] = [];
    const deps: TuiDeps = {
      now: () => NOW,
      loadSessions: async () => [mkRef(0)],
      summarize: async (r) => summary(`title of ${r.sessionId}`),
      sessionState: () => "new",
      nerReadiness: async () => "off",
      initRedaction: vi.fn(async () => {}),
      prepare: async (r) => prepared(r, `Redacted ${r.sessionId}`),
      isLoggedIn: async () => true,
      login: async () => {},
      disclaimerAccepted: async () => true,
      acceptDisclaimer: async () => {},
      initialPublish: true,
      termsToAccept: vi.fn(termsToAccept),
      acceptTerms: vi.fn(async () => {}),
      upload: async (p, publish) => {
        uploaded.push(`${p.ref.sessionId}:${publish}`);
        return {
          traceId: `t_${p.ref.sessionId}`,
          status: publish ? "published" : "draft",
          url: `https://traces.test/${publish ? "t" : "drafts"}/t_${p.ref.sessionId}`,
          isUpdate: false,
          timedOut: false,
          blocked: false,
          lastError: null,
          riskFlags: [],
        };
      },
    };
    return { deps, uploaded };
  }

  async function toOptions(deps: TuiDeps) {
    const ui = render(wrap(<App deps={deps} />));
    await tick(200);
    await type(ui.stdin, " ", KEYS.enter);
    await tick(50);
    await type(ui.stdin, KEYS.enter);
    await tick(30);
    expect(ui.lastFrame()).toContain("› Publish now");
    return ui;
  }

  it("asks before publishing, records acceptance, then uploads", async () => {
    const { deps, uploaded } = termsDeps(async () => links);
    const ui = await toOptions(deps);
    await type(ui.stdin, KEYS.enter);
    await tick(30);
    const f = ui.lastFrame()!;
    expect(f).toContain("Accept the Terms to publish");
    expect(f).toContain("https://traces.test/terms");
    expect(f).toContain("https://traces.test/disclaimer");
    expect(f).toContain("https://traces.test/privacy");
    expect(uploaded).toEqual([]);
    await type(ui.stdin, "y");
    await tick(50);
    expect(deps.acceptTerms).toHaveBeenCalledTimes(1);
    expect(uploaded).toEqual(["sess-0000:true"]);
    expect(ui.lastFrame()).toContain("published: https://traces.test/t/t_sess-0000");
    ui.unmount();
  });

  it("uploads nothing when declined, and drafts skip the check", async () => {
    const { deps, uploaded } = termsDeps(async () => links);
    const ui = await toOptions(deps);
    await type(ui.stdin, KEYS.enter);
    await tick(30);
    await type(ui.stdin, "n");
    expect(ui.lastFrame()).toContain("Terms not accepted; nothing was published");
    expect(ui.lastFrame()).toContain("› Publish now");
    expect(deps.acceptTerms).not.toHaveBeenCalled();
    expect(uploaded).toEqual([]);
    await type(ui.stdin, KEYS.tab, KEYS.enter);
    await tick(50);
    expect(deps.termsToAccept).toHaveBeenCalledTimes(1);
    expect(uploaded).toEqual(["sess-0000:false"]);
    ui.unmount();
  });

  it("publishes straight away when nothing needs accepting", async () => {
    const { deps, uploaded } = termsDeps(async () => null);
    const ui = await toOptions(deps);
    await type(ui.stdin, KEYS.enter);
    await tick(50);
    expect(deps.acceptTerms).not.toHaveBeenCalled();
    expect(uploaded).toEqual(["sess-0000:true"]);
    ui.unmount();
  });

  it("disables Publish with an explanation when name detection didn't run", async () => {
    const { deps, uploaded } = termsDeps(async () => null);
    deps.prepare = async (r) =>
      prepared(r, `Redacted ${r.sessionId}`, { nerStatus: "not-downloaded" });
    const ui = render(wrap(<App deps={deps} />));
    await tick(200);
    await type(ui.stdin, " ", KEYS.enter);
    await tick(50);
    await type(ui.stdin, KEYS.enter);
    await tick(30);
    const f = ui.lastFrame()!;
    expect(f).toContain("Publish is unavailable: name detection didn't run");
    expect(f).toContain("its model isn't downloaded");
    expect(f).toContain("--download-ner");
    expect(f).toContain("› Private draft");
    expect(f).not.toContain("toggle draft/publish");
    await type(ui.stdin, KEYS.tab);
    await tick(20);
    expect(ui.lastFrame()).toContain("› Private draft");
    await type(ui.stdin, KEYS.enter);
    await tick(50);
    expect(deps.termsToAccept).not.toHaveBeenCalled();
    expect(uploaded).toEqual(["sess-0000:false"]);
    ui.unmount();
  });

  it("allows Publish when name detection was turned off on purpose", async () => {
    const { deps, uploaded } = termsDeps(async () => null);
    deps.prepare = async (r) =>
      prepared(r, `Redacted ${r.sessionId}`, { nerStatus: "disabled", nerOptOut: true });
    const ui = await toOptions(deps);
    expect(ui.lastFrame()).not.toContain("Publish is unavailable");
    await type(ui.stdin, KEYS.enter);
    await tick(50);
    expect(uploaded).toEqual(["sess-0000:true"]);
    ui.unmount();
  });

  it("doesn't publish when the Terms can't be checked", async () => {
    const { deps, uploaded } = termsDeps(async () => {
      throw new Error("Could not reach https://traces.test (ECONNREFUSED).");
    });
    const ui = await toOptions(deps);
    await type(ui.stdin, KEYS.enter);
    await tick(30);
    expect(ui.lastFrame()).toContain("Could not check whether you accepted the Terms");
    expect(uploaded).toEqual([]);
    ui.unmount();
  });
});

describe("publishBlockReason", () => {
  const item = (codes: string[], over: Partial<PreparedTrace> = {}) =>
    ({
      nerStatus: "loaded",
      nerOptOut: false,
      nerStrength: "low",
      report: { riskFlags: codes.map((code) => ({ code, severity: "high", message: "" })) },
      ...over,
    }) as unknown as PreparedTrace;

  it("explains a trace the name detector only partly scanned", () => {
    expect(publishBlockReason([item([])])).toBeNull();
    expect(publishBlockReason([item(["ner_budget_exceeded"])])).toMatch(
      /more text than name detection scans.*--allow-partial-ner/,
    );
    expect(
      publishBlockReason([item(["ner_budget_exceeded"], { allowPartialNer: true })]),
    ).toBeNull();
    expect(publishBlockReason([item(["ner_budget_exceeded", "ner_failed"])])).toMatch(
      /failed while redacting/,
    );
  });
});
