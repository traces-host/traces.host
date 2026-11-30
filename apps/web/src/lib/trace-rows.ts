import type {
  AssistantMessage,
  EventMessage,
  Message,
  Subagent,
  ToolMessage,
  UserMessage,
} from "@traces-host/format";

/**
 * One rendered block of the conversation. Tool results are attached to the assistant message
 * that issued the call, and subagents are attached to the tool call that spawned them.
 */
export type TraceRow =
  | { kind: "user"; key: string; index: number; turn: number; message: UserMessage }
  | {
      kind: "assistant";
      key: string;
      index: number;
      turn: number;
      message: AssistantMessage;
      /** tool_call id → its result message. */
      results: Record<string, ToolMessage>;
      /** tool_call id → subagents spawned by it. */
      subagents: Record<string, Subagent[]>;
      /**
       * Directly follows another assistant message of the same turn and model (agents often
       * write one message per tool call), so its "Assistant" header is redundant.
       */
      continued: boolean;
    }
  | { kind: "tool"; key: string; index: number; turn: number; message: ToolMessage }
  | { kind: "event"; key: string; index: number; turn: number; message: EventMessage }
  | { kind: "subagent"; key: string; index: number; turn: number; subagent: Subagent };

export interface RowsResult {
  rows: TraceRow[];
  /** Number of user turns. */
  turns: number;
  /** Row index where each turn starts (turn n → turnStarts[n - 1]). */
  turnStarts: number[];
}

/** Flattens messages (and subagents) into render rows. Pure; safe for huge traces (O(n)). */
export function buildRows(
  messages: Message[],
  subagents: Subagent[] = [],
  keyPrefix = "m",
): RowsResult {
  const callIds = new Set<string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const p of m.content) if (p.type === "tool_call") callIds.add(p.id);
  }
  const resultByCall = new Map<string, ToolMessage>();
  const paired = new Set<number>();
  messages.forEach((m, i) => {
    if (m.role === "tool" && callIds.has(m.tool_call_id) && !resultByCall.has(m.tool_call_id)) {
      resultByCall.set(m.tool_call_id, m);
      paired.add(i);
    }
  });
  const subsByCall = new Map<string, Subagent[]>();
  const orphanSubs: Subagent[] = [];
  for (const s of subagents) {
    if (s.parent_tool_call_id && callIds.has(s.parent_tool_call_id)) {
      const list = subsByCall.get(s.parent_tool_call_id) ?? [];
      list.push(s);
      subsByCall.set(s.parent_tool_call_id, list);
    } else orphanSubs.push(s);
  }

  const rows: TraceRow[] = [];
  const turnStarts: number[] = [];
  let turn = 0;
  messages.forEach((m, i) => {
    const key = `${keyPrefix}${i}`;
    switch (m.role) {
      case "user":
        turn++;
        turnStarts.push(rows.length);
        rows.push({ kind: "user", key, index: i, turn, message: m });
        break;
      case "assistant": {
        const results: Record<string, ToolMessage> = {};
        const subs: Record<string, Subagent[]> = {};
        for (const p of m.content) {
          if (p.type !== "tool_call") continue;
          const r = resultByCall.get(p.id);
          if (r) results[p.id] = r;
          const s = subsByCall.get(p.id);
          if (s) subs[p.id] = s;
        }
        const prev = rows[rows.length - 1];
        const continued =
          prev?.kind === "assistant" && prev.turn === turn && prev.message.model === m.model;
        rows.push({
          kind: "assistant",
          key,
          index: i,
          turn,
          message: m,
          results,
          subagents: subs,
          continued,
        });
        break;
      }
      case "tool":
        if (!paired.has(i)) rows.push({ kind: "tool", key, index: i, turn, message: m });
        break;
      case "event":
        rows.push({ kind: "event", key, index: i, turn, message: m });
        break;
    }
  });
  orphanSubs.forEach((s, j) => {
    rows.push({
      kind: "subagent",
      key: `${keyPrefix}s${j}`,
      index: messages.length + j,
      turn,
      subagent: s,
    });
  });
  return { rows, turns: turn, turnStarts };
}

/** Rough initial height guess (px) before an item is measured; better guesses = less jumping. */
export function estimateRowHeight(row: TraceRow): number {
  const textLen = (parts: { type: string; text?: string }[]) =>
    parts.reduce((n, p) => n + (typeof p.text === "string" ? Math.min(p.text.length, 4000) : 0), 0);
  switch (row.kind) {
    case "user":
      return 72 + Math.ceil(textLen(row.message.content) / 90) * 22;
    case "assistant": {
      const calls = row.message.content.filter((p) => p.type === "tool_call").length;
      return (
        (row.continued ? 16 : 40) + Math.ceil(textLen(row.message.content) / 90) * 22 + calls * 46
      );
    }
    case "tool":
      return 96;
    case "event":
      return 48;
    case "subagent":
      return 80;
  }
}

/** Plain text of a message (for copy buttons and accessibility labels). */
export function messageText(m: Message): string {
  return m.content
    .map((p) =>
      p.type === "text" || p.type === "reasoning" || p.type === "compaction" ? p.text : "",
    )
    .filter(Boolean)
    .join("\n\n");
}

/** Best-effort language guess for a tool call argument / output (drives Shiki). */
export function guessLanguage(hint: {
  path?: string | null;
  toolKind?: string;
  text?: string;
}): string {
  const p = hint.path?.toLowerCase() ?? "";
  const ext = p.includes(".") ? p.slice(p.lastIndexOf(".") + 1) : "";
  const byExt: Record<string, string> = {
    ts: "typescript",
    mts: "typescript",
    cts: "typescript",
    tsx: "tsx",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "jsx",
    json: "json",
    py: "python",
    rs: "rust",
    go: "go",
    rb: "ruby",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    c: "c",
    h: "c",
    cc: "cpp",
    cpp: "cpp",
    hpp: "cpp",
    cs: "csharp",
    php: "php",
    sql: "sql",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    md: "markdown",
    mdx: "markdown",
    html: "html",
    css: "css",
    scss: "scss",
    vue: "vue",
    svelte: "svelte",
    diff: "diff",
    patch: "diff",
    dockerfile: "dockerfile",
  };
  if (ext && byExt[ext]) return byExt[ext]!;
  if (p.endsWith("dockerfile")) return "dockerfile";
  if (hint.toolKind === "shell") return "bash";
  const t = hint.text?.trimStart() ?? "";
  if (t.startsWith("diff --git") || /^(---|\+\+\+) /m.test(t.slice(0, 400))) return "diff";
  if (t.startsWith("{") || t.startsWith("[")) return "json";
  return "text";
}
