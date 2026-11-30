import type { ToolCallPart, ToolKind, ToolMessage } from "@traces-host/format";
import { type DiffLine, diffLines, diffStats, type PatchFile, parsePatch } from "./diff";

/**
 * Pure helpers that turn a tool call (and its result) into what the viewer shows: a readable
 * header (verb, summary, stats) and a normalized model of the arguments per tool kind. Every
 * agent names its tools and arguments differently; this is where those differences are absorbed.
 */

type Args = Record<string, unknown>;

/** First string-valued argument among `keys` (string arrays are joined with spaces). */
export function stringArg(args: Args, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string"))
      return v.join(" ");
  }
  return null;
}

const FILE_PATH_KEYS = [
  "file_path",
  "filePath",
  "absolute_path",
  "notebook_path",
  "path",
  "filename",
  "file",
];

export function filePathArg(args: Args): string | null {
  return stringArg(args, ...FILE_PATH_KEYS);
}

/** Collapses whitespace and trims to `max` characters (with an ellipsis). */
export function oneLine(text: string, max = 160): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Long paths keep their tail (the file name is the useful part): "…/src/lib/diff.ts". */
export function shortenPath(path: string, max = 64): string {
  if (path.length <= max) return path;
  const parts = path.split("/");
  let out = parts.pop() ?? path;
  while (parts.length) {
    const next = `${parts[parts.length - 1]}/${out}`;
    if (next.length + 2 > max) break;
    out = next;
    parts.pop();
  }
  return `…/${out}`;
}

const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "/bin/bash", "/bin/sh", "/bin/zsh"]);

/** The command a shell tool ran; unwraps argv forms like ["bash", "-lc", "<script>"]. */
export function shellCommand(args: Args): string | null {
  const v = args.command ?? args.cmd ?? args.script;
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    const argv = v as string[];
    if (argv.length === 3 && SHELL_WRAPPERS.has(argv[0]!) && /^-l?c$/.test(argv[1]!))
      return argv[2]!;
    if (
      argv.length === 3 &&
      /^(pwsh|powershell)(\.exe)?$/i.test(argv[0]!) &&
      /^-c(ommand)?$/i.test(argv[1]!)
    )
      return argv[2]!;
    return argv
      .map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`))
      .join(" ");
  }
  const input = args.input;
  if (typeof input === "string" && Object.keys(args).length === 1) return input;
  return null;
}

export function workdirArg(args: Args): string | null {
  return stringArg(args, "workdir", "cwd", "dir_path", "directory", "working_directory");
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escape sequences
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
  return text.includes("\u001b") ? text.replace(ANSI, "") : text;
}

/** Claude Code wraps tool errors in <tool_use_error>…</tool_use_error>. */
export function unwrapToolError(text: string): string {
  const m = /^\s*<tool_use_error>([\s\S]*)<\/tool_use_error>\s*$/.exec(text);
  return m ? m[1]!.trim() : text;
}

export interface ShellOutput {
  /** The command's output with any agent-added header (exit code, wall time…) removed. */
  body: string;
  exitCode: number | null;
  /** Wall time as reported by the agent, e.g. "1.2s". */
  wallTime: string | null;
}

const SHELL_HEADER =
  /^(Chunk ID|Wall time|Process exited with code|Exit code|Original token count|Total output lines|Process running with session ID)\b/;

/**
 * Splits agent-added metadata off shell output. Handles Codex (JSON `{output, metadata}` and the
 * "Exit code: / Wall time: / Output:" header), Gemini ("Command: … Output: … Exit Code: …") and
 * Claude Code ("Exit code N" first line on failures).
 */
export function parseShellOutput(raw: string): ShellOutput {
  const text = raw.replace(/\r\n/g, "\n");
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") && trimmed.includes('"output"')) {
    try {
      const v = JSON.parse(trimmed) as { output?: unknown; metadata?: Record<string, unknown> };
      if (typeof v.output === "string") {
        const code = v.metadata?.exit_code;
        const secs = v.metadata?.duration_seconds;
        return {
          body: v.output,
          exitCode: typeof code === "number" ? code : null,
          wallTime: typeof secs === "number" ? formatSeconds(secs) : null,
        };
      }
    } catch {
      // not JSON; fall through
    }
  }
  const lines = text.split("\n");
  if (SHELL_HEADER.test(lines[0] ?? "")) {
    let exitCode: number | null = null;
    let wallTime: string | null = null;
    let i = 0;
    for (; i < lines.length; i++) {
      const l = lines[i]!;
      const code = /^(?:Process exited with code|Exit code:?)\s*(-?\d+)/.exec(l);
      if (code) exitCode = Number.parseInt(code[1]!, 10);
      const wall = /^Wall time:\s*([\d.]+)\s*s/.exec(l);
      if (wall) wallTime = formatSeconds(Number.parseFloat(wall[1]!));
      if (l === "Output:" || l.startsWith("Output: ")) {
        const rest = l === "Output:" ? lines.slice(i + 1) : [l.slice(8), ...lines.slice(i + 1)];
        return { body: rest.join("\n"), exitCode, wallTime };
      }
      if (!SHELL_HEADER.test(l)) break;
    }
    // Claude Code: "Exit code 1" then the output, no "Output:" marker.
    if (exitCode !== null && i <= 1) return { body: lines.slice(1).join("\n"), exitCode, wallTime };
  }
  if (lines[0]?.startsWith("Command: ") && /\nOutput: /.test(text)) {
    const out =
      /\nOutput: ([\s\S]*?)(?:\nError: [\s\S]*?)?(?:\nExit Code: (-?\d+))?(?:\nSignal: [\s\S]*)?$/.exec(
        text,
      );
    if (out) {
      const body = out[1]!.trim() === "(empty)" ? "" : out[1]!;
      return { body, exitCode: out[2] ? Number.parseInt(out[2], 10) : null, wallTime: null };
    }
  }
  return { body: text, exitCode: null, wallTime: null };
}

function formatSeconds(s: number): string {
  if (!Number.isFinite(s)) return "";
  if (s < 1) return `${Math.round(s * 1000)}ms`;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export interface NumberedText {
  startLine: number;
  endLine: number;
  code: string;
  /** Non-numbered text after the numbered block (e.g. a truncation note). */
  trailing: string | null;
}

const NUMBERED_ARROW = /^\s*(\d+)(?:→|\t)(.*)$/;
const NUMBERED_L = /^L(\d+): ?(.*)$/;

/**
 * Detects file contents with a line-number prefix on every line (Claude Code `   12→code` or
 * `12\tcode`, Codex `L12: code`) and splits the numbers off so they render in a gutter instead
 * of polluting highlighting and copy/paste. Numbers must be consecutive.
 */
export function parseNumberedLines(text: string): NumberedText | null {
  const lines = text.split(/\r?\n/);
  const first = lines[0] ?? "";
  const re = NUMBERED_ARROW.test(first)
    ? NUMBERED_ARROW
    : NUMBERED_L.test(first)
      ? NUMBERED_L
      : null;
  if (!re) return null;
  const out: string[] = [];
  let start = 0;
  let prev = -1;
  let i = 0;
  for (; i < lines.length; i++) {
    const m = re.exec(lines[i]!);
    if (!m) break;
    const n = Number.parseInt(m[1]!, 10);
    if (prev !== -1 && n !== prev + 1) break;
    if (prev === -1) start = n;
    prev = n;
    out.push(m[2]!);
  }
  // A numbering gap means this isn't one clean block (or isn't numbered output at all).
  if (i < lines.length && re.test(lines[i]!)) return null;
  const rest = lines.slice(i).join("\n").trim();
  if (rest && rest.split("\n").length > out.length) return null;
  return { startLine: start, endLine: prev, code: out.join("\n"), trailing: rest || null };
}

/** Pretty-prints compact JSON output; null when the text isn't a JSON object/array. */
export function prettyJson(text: string): string | null {
  const t = text.trim();
  if (
    t.length > 200_000 ||
    !((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))
  )
    return null;
  try {
    const v: unknown = JSON.parse(t);
    if (v === null || typeof v !== "object") return null;
    const pretty = JSON.stringify(v, null, 2);
    return pretty === t ? null : pretty;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Todos / plans
// ---------------------------------------------------------------------------------------------

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoItem {
  text: string;
  status: TodoStatus;
}

export interface TodoList {
  items: TodoItem[];
  /** Free-text note that came with the plan (Codex `explanation`). */
  note: string | null;
}

function todoStatus(v: unknown): TodoStatus {
  const s = typeof v === "string" ? v.toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (["completed", "complete", "done", "finished", "success"].includes(s)) return "completed";
  if (["in_progress", "inprogress", "active", "doing", "running", "started"].includes(s))
    return "in_progress";
  if (["cancelled", "canceled", "skipped", "abandoned"].includes(s)) return "cancelled";
  return "pending";
}

/** Normalizes TodoWrite / update_plan / write_todos / todowrite style arguments. */
export function todoList(args: Args): TodoList | null {
  const list = args.todos ?? args.plan ?? args.items ?? args.tasks;
  if (!Array.isArray(list)) return null;
  const items: TodoItem[] = [];
  for (const it of list) {
    if (typeof it === "string") {
      items.push({ text: it, status: "pending" });
      continue;
    }
    if (!it || typeof it !== "object") continue;
    const o = it as Args;
    const text = stringArg(o, "content", "step", "description", "text", "title", "subject", "task");
    if (text === null) continue;
    items.push({
      text,
      status: todoStatus(o.status ?? (o.completed === true ? "completed" : null)),
    });
  }
  if (items.length === 0 && list.length > 0) return null;
  return { items, note: stringArg(args, "explanation", "note") };
}

// ---------------------------------------------------------------------------------------------
// Questions to the user
// ---------------------------------------------------------------------------------------------

export interface QuestionOption {
  label: string;
  description: string | null;
}

export interface Question {
  header: string | null;
  question: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

function options(v: unknown): QuestionOption[] {
  if (!Array.isArray(v)) return [];
  const out: QuestionOption[] = [];
  for (const o of v) {
    if (typeof o === "string") out.push({ label: o, description: null });
    else if (o && typeof o === "object") {
      const label = stringArg(o as Args, "label", "value", "text", "title");
      if (label !== null)
        out.push({ label, description: stringArg(o as Args, "description", "detail") });
    }
  }
  return out;
}

/** Normalizes AskUserQuestion / request_user_input / ask_user / question arguments. */
export function questionList(args: Args): Question[] | null {
  const qs = args.questions;
  const toQuestion = (o: Args): Question | null => {
    const question = stringArg(o, "question", "prompt", "text", "message");
    if (question === null) return null;
    return {
      header: stringArg(o, "header", "title"),
      question,
      options: options(o.options ?? o.choices),
      multiSelect: o.multiSelect === true || o.multi_select === true || o.multiple === true,
    };
  };
  if (Array.isArray(qs)) {
    const out = qs
      .map((q) =>
        typeof q === "string"
          ? { header: null, question: q, options: [], multiSelect: false }
          : q && typeof q === "object"
            ? toQuestion(q as Args)
            : null,
      )
      .filter((q): q is Question => q !== null);
    return out.length ? out : null;
  }
  const single = toQuestion(args);
  return single ? [single] : null;
}

// ---------------------------------------------------------------------------------------------
// Subagents and web
// ---------------------------------------------------------------------------------------------

export interface SubagentArgs {
  agentType: string | null;
  description: string | null;
  prompt: string | null;
}

export function subagentArgs(args: Args): SubagentArgs {
  return {
    agentType: stringArg(args, "subagent_type", "agent_type", "agent_name", "agent"),
    description: stringArg(args, "description", "task_name", "name", "title"),
    prompt: stringArg(
      args,
      "prompt",
      "message",
      "objective",
      "task",
      "instructions",
      "query",
      "input",
    ),
  };
}

export interface WebArgs {
  url: string | null;
  query: string | null;
  prompt: string | null;
}

export function webArgs(args: Args): WebArgs {
  return {
    url: stringArg(args, "url", "uri", "urls"),
    query: stringArg(args, "query", "q", "search_query", "search_term"),
    prompt: stringArg(args, "prompt"),
  };
}

/** http(s) URLs only (trace content is untrusted). */
export function safeUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------------------------

export interface FileDiff {
  path: string | null;
  op: "add" | "update" | "delete";
  moveTo: string | null;
  /** null when the diff was too large to compute (fall back to before/after). */
  lines: DiffLine[] | null;
  /** Raw before/after, kept for the fallback view. */
  before: string | null;
  after: string | null;
  replaceAll: boolean;
  added: number;
  removed: number;
}

export type EditModel =
  | { type: "diff"; files: FileDiff[]; added: number; removed: number }
  | { type: "write"; path: string | null; content: string; lines: number };

const OLD_KEYS = ["old_string", "oldString", "old_str", "oldText", "old_text"];
const NEW_KEYS = ["new_string", "newString", "new_str", "newText", "new_text"];
const PATCH_KEYS = ["patch", "patchText", "patch_text", "diff", "input"];
const CONTENT_KEYS = ["content", "contents", "new_source", "file_text", "text"];

/** Rows a hunk separator adds between independent edits to one file. */
const SEPARATOR: DiffLine = { type: "hunk", text: "", oldNo: null, newNo: null };

function replaceDiff(
  path: string | null,
  edits: { before: string; after: string; all: boolean }[],
): FileDiff {
  const lines: DiffLine[] = [];
  let failed = false;
  for (const [i, e] of edits.entries()) {
    const d = diffLines(e.before, e.after);
    if (!d) {
      failed = true;
      break;
    }
    if (i > 0) lines.push(SEPARATOR);
    lines.push(...d);
  }
  const stats = failed ? { added: 0, removed: 0 } : diffStats(lines);
  return {
    path,
    op: "update",
    moveTo: null,
    lines: failed ? null : lines,
    before: edits.map((e) => e.before).join("\n\n"),
    after: edits.map((e) => e.after).join("\n\n"),
    replaceAll: edits.some((e) => e.all),
    ...stats,
  };
}

function fromPatch(files: PatchFile[]): EditModel {
  const out: FileDiff[] = files.map((f) => ({
    path: f.path || null,
    op: f.op,
    moveTo: f.moveTo,
    lines: f.lines,
    before: null,
    after: null,
    replaceAll: false,
    added: f.added,
    removed: f.removed,
  }));
  return {
    type: "diff",
    files: out,
    added: out.reduce((n, f) => n + f.added, 0),
    removed: out.reduce((n, f) => n + f.removed, 0),
  };
}

/** A patch embedded in a shell command (Codex: `apply_patch <<'EOF' … EOF`). */
export function shellPatch(command: string | null): EditModel | null {
  if (!command?.includes("*** Begin Patch")) return null;
  const files = parsePatch(command);
  return files ? fromPatch(files) : null;
}

/** Normalizes edit/write tool arguments into a diff or a full-file write. */
export function editModel(call: ToolCallPart): EditModel | null {
  const a = call.arguments;
  const path = filePathArg(a);
  const before = stringArg(a, ...OLD_KEYS);
  const after = stringArg(a, ...NEW_KEYS);
  const all = a.replace_all === true || a.replaceAll === true;
  if (before !== null && after !== null) {
    const f = replaceDiff(path, [{ before, after, all }]);
    return { type: "diff", files: [f], added: f.added, removed: f.removed };
  }
  if (Array.isArray(a.edits)) {
    const edits = a.edits
      .filter((e): e is Args => !!e && typeof e === "object")
      .map((e) => ({
        before: stringArg(e, ...OLD_KEYS),
        after: stringArg(e, ...NEW_KEYS),
        all: e.replace_all === true || e.replaceAll === true,
      }))
      .filter(
        (e): e is { before: string; after: string; all: boolean } =>
          e.before !== null && e.after !== null,
      );
    if (edits.length) {
      const f = replaceDiff(path, edits);
      return { type: "diff", files: [f], added: f.added, removed: f.removed };
    }
  }
  const patch = stringArg(a, ...PATCH_KEYS);
  if (patch !== null) {
    const files = parsePatch(patch);
    if (files) return fromPatch(files);
  }
  const content = stringArg(a, ...CONTENT_KEYS);
  if (content !== null && (path !== null || call.kind === "write")) {
    const n = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    return { type: "write", path, content, lines: n };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------------------------

/** Which icon/renderer a call uses; usually its kind, but a shell `apply_patch` is an edit. */
export type ToolDisplayKind = ToolKind;

export interface ToolDescription {
  display: ToolDisplayKind;
  /** Short action label ("Ran", "Read", "Edited", or a tool name). */
  verb: string;
  /** One-line summary of what the call did (path, command, query…). */
  summary: string;
  /** Render the summary in monospace (paths, commands) or as prose (descriptions). */
  summaryMono: boolean;
  /** Extra short label, e.g. subagent type or MCP server. */
  tag: string | null;
  /** Show the raw tool name beside the verb (when the verb doesn't already contain it). */
  showName: boolean;
  edit: EditModel | null;
  /** Output line range for reads ("L12–40"). */
  range: string | null;
  exitCode: number | null;
  /** Open by default when the viewer isn't forcing all tools open/closed. */
  defaultOpen: boolean;
}

/** `mcp__github__create_issue` → { server: "github", tool: "create_issue" }. */
export function mcpName(name: string): { server: string; tool: string } | null {
  const m = /^mcp(?:__|_|:|\.)(.+?)(?:__|:|\.)(.+)$/i.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : null;
}

const SUMMARY_KEYS = [
  "command",
  "cmd",
  "file_path",
  "filePath",
  "absolute_path",
  "path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
  "input",
];

/** Generic one-line summary: the first meaningful string argument. */
export function summarizeArgs(args: Args): string {
  for (const k of SUMMARY_KEYS) {
    const v = stringArg(args, k);
    if (v?.trim()) return oneLine(v);
  }
  const first = Object.values(args).find((v) => typeof v === "string" && v.trim()) as
    | string
    | undefined;
  return first ? oneLine(first) : "";
}

function shellVerb(name: string): string {
  const n = name.toLowerCase();
  if (n === "bashoutput") return "Shell output";
  if (n === "killshell" || n === "killbash") return "Stopped shell";
  if (n === "write_stdin") return "Sent input";
  return "Ran";
}

function searchVerb(name: string): string {
  const n = name.toLowerCase();
  if (["ls", "list", "list_dir", "list_directory"].includes(n)) return "Listed";
  if (["glob", "find"].includes(n)) return "Found files";
  if (n === "toolsearch") return "Searched tools";
  return "Searched";
}

function todoVerb(name: string): string {
  const n = name.toLowerCase();
  if (n === "update_plan" || n === "plan") return "Updated plan";
  if (n === "todoread" || n === "tasklist" || n === "taskget") return "Read todos";
  if (n === "taskcreate") return "Created task";
  if (n === "taskupdate") return "Updated task";
  return "Updated todos";
}

const WEB_FETCH = new Set(["webfetch", "web_fetch", "fetch"]);

/** Builds the header model for one tool call. Pure; memoize per call. */
export function describeToolCall(call: ToolCallPart, result?: ToolMessage): ToolDescription {
  const a = call.arguments;
  const base: ToolDescription = {
    display: call.kind,
    verb: call.name,
    summary: summarizeArgs(a),
    summaryMono: true,
    tag: null,
    showName: false,
    edit: null,
    range: null,
    exitCode: null,
    defaultOpen: false,
  };
  const resultText = result ? toolResultText(result) : "";
  switch (call.kind) {
    case "shell": {
      const command = shellCommand(a);
      const patch = shellPatch(command);
      if (patch && patch.type === "diff") {
        return {
          ...base,
          display: "edit",
          verb: "Edited",
          summary: patchSummary(patch),
          showName: true,
          edit: patch,
        };
      }
      const description = stringArg(a, "description");
      const exitCode = result ? parseShellOutput(resultText).exitCode : null;
      return {
        ...base,
        verb: shellVerb(call.name),
        summary: description?.trim()
          ? oneLine(description)
          : command
            ? oneLine(command)
            : base.summary,
        summaryMono: !description?.trim(),
        showName: true,
        exitCode,
      };
    }
    case "read": {
      const path = filePathArg(a);
      const numbered = result && !result.is_error ? parseNumberedLines(resultText) : null;
      const many = stringArg(a, "paths", "file_paths");
      return {
        ...base,
        verb: call.name.toLowerCase() === "view_image" ? "Viewed" : "Read",
        summary: path ? shortenPath(path) : many ? oneLine(many) : base.summary,
        showName: true,
        range:
          numbered && numbered.endLine > numbered.startLine
            ? `L${numbered.startLine}–${numbered.endLine}`
            : null,
      };
    }
    case "write":
    case "edit": {
      const edit = editModel(call);
      const path = filePathArg(a);
      return {
        ...base,
        verb: call.kind === "write" ? "Wrote" : "Edited",
        summary: path
          ? shortenPath(path)
          : edit?.type === "diff"
            ? patchSummary(edit)
            : base.summary,
        showName: true,
        edit,
      };
    }
    case "search": {
      const pattern = stringArg(a, "pattern", "query", "regex", "glob", "name");
      const where = stringArg(a, "path", "dir_path", "directory", "cwd");
      const filter = stringArg(a, "glob", "include", "type");
      const verb = searchVerb(call.name);
      let summary = base.summary;
      if (pattern) {
        summary = oneLine(pattern, 100);
        if (where) summary += `  in ${shortenPath(where, 48)}`;
        if (filter && filter !== pattern) summary += `  (${filter})`;
      } else if (where) summary = shortenPath(where);
      return { ...base, verb, summary, showName: true };
    }
    case "web": {
      const w = webArgs(a);
      const fetch = WEB_FETCH.has(call.name.toLowerCase()) || (!!w.url && !w.query);
      let summary = base.summary;
      if (w.url) {
        const safe = safeUrl(w.url);
        summary = safe
          ? oneLine(safe.replace(/^https?:\/\//, "").replace(/\/$/, ""), 120)
          : oneLine(w.url);
      } else if (w.query) summary = oneLine(w.query);
      return {
        ...base,
        verb: fetch ? "Fetched" : "Searched web",
        summary,
        summaryMono: !w.query || !!w.url,
        showName: true,
      };
    }
    case "subagent": {
      const s = subagentArgs(a);
      return {
        ...base,
        verb: "Subagent",
        summary: s.description ? oneLine(s.description) : s.prompt ? oneLine(s.prompt) : "",
        summaryMono: false,
        tag: s.agentType,
        showName: true,
      };
    }
    case "todo": {
      const list = todoList(a);
      const done = list?.items.filter((t) => t.status === "completed").length ?? 0;
      const active = list?.items.find((t) => t.status === "in_progress");
      return {
        ...base,
        verb: todoVerb(call.name),
        summary: list
          ? `${done}/${list.items.length} done${active ? ` · ${oneLine(active.text, 100)}` : ""}`
          : base.summary,
        summaryMono: !list,
        showName: true,
        defaultOpen: !!list && list.items.length > 0,
      };
    }
    case "ask_user": {
      const qs = questionList(a);
      return {
        ...base,
        verb: "Asked user",
        summary: qs ? oneLine(qs[0]!.question) : base.summary,
        summaryMono: !qs,
        showName: true,
        defaultOpen: !!qs,
      };
    }
    case "mcp": {
      const m = mcpName(call.name);
      return m ? { ...base, verb: m.tool, tag: m.server } : base;
    }
    default:
      return base;
  }
}

function patchSummary(edit: Extract<EditModel, { type: "diff" }>): string {
  const paths = edit.files.map((f) => f.path).filter((p): p is string => !!p);
  if (paths.length === 0) return "";
  if (paths.length === 1) return shortenPath(paths[0]!);
  return `${shortenPath(paths[0]!, 48)} +${paths.length - 1} more`;
}

/** Text of a tool result (images are omitted from traces). */
export function toolResultText(result: ToolMessage): string {
  return result.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
}
