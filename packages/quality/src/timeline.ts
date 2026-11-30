/**
 * Flattens a canonical trace into an ordered timeline of tool events, split into episodes at
 * each human-written user message. Subagent runs are spliced in right after the tool call that
 * spawned them; runs whose parent is unknown are appended and marked unordered.
 */
import type {
  AgentId,
  Message,
  Subagent,
  ToolCallPart,
  ToolMessage,
  Trace,
} from "@traces-host/format";
import { extractCommand, type ParsedCommand, parseCommand } from "./commands.js";
import { type EditInfo, editFromCall, isCodePath } from "./edits.js";
import { evaluateEdit, evaluateShell, isUserRejection, type Outcome, UNKNOWN } from "./outcomes.js";
import { cleanResultText, humanText, partsText } from "./text.js";

export type EpisodeType = "change" | "investigate" | "conversation";

export interface ToolEvent {
  seq: number;
  depth: number;
  episode: number;
  /** False for subagent events whose position relative to the main thread is unknown. */
  ordered: boolean;
  /** Loop-detection window: bumps at every compaction and episode boundary. */
  segment: number;
  call: ToolCallPart;
  result: ToolMessage | null;
  resultText: string;
  truncated: boolean;
  command: ParsedCommand | null;
  edit: EditInfo | null;
  /** Edit touched at least one source-code file (not docs, config, lockfiles, generated). */
  codeEdit: boolean;
  outcome: Outcome;
  rejected: boolean;
  /** Codex write_stdin polls whose output was attributed to the command they belong to. */
  linkedPoll: boolean;
}

export interface HumanTurn {
  episode: number;
  text: string;
  /** Typed right after an interruption (the redirect belongs to that interruption). */
  afterInterrupt: boolean;
  /** Index into trace.messages. */
  index: number;
}

export interface Episode {
  index: number;
  type: EpisodeType;
  prompt: string;
}

export interface Timeline {
  agent: AgentId;
  reliableErrorFlag: boolean;
  events: ToolEvent[];
  episodes: Episode[];
  humans: HumanTurn[];
  /** Interruptions followed by more human input (a redirect, not an abandoned session). */
  midInterruptions: number;
  /** Top-level messages, used to judge how the session ended. */
  messages: Message[];
  assistantChars: number;
  outputTokens: number | null;
  anomalies: string[];
}

/** Agents whose tool-result `is_error` mirrors the command's exit status. */
const RELIABLE_ERROR_FLAG: Record<AgentId, boolean> = {
  "claude-code": true,
  codex: false,
  pi: true,
  opencode: true,
  "gemini-cli": true,
};

function indexResults(messages: Message[]): Map<string, ToolMessage> {
  const out = new Map<string, ToolMessage>();
  for (const m of messages) if (m.role === "tool") out.set(m.tool_call_id, m);
  return out;
}

export function buildTimeline(trace: Trace): Timeline {
  const agent = trace.source.agent;
  const reliableErrorFlag = RELIABLE_ERROR_FLAG[agent] ?? false;
  const events: ToolEvent[] = [];
  const humans: HumanTurn[] = [];
  const anomalies: string[] = [];
  const subsByParent = new Map<string, Subagent[]>();
  const allTopCallIds = new Set<string>();
  for (const m of trace.messages)
    if (m.role === "assistant")
      for (const p of m.content) if (p.type === "tool_call") allTopCallIds.add(p.id);
  const unlinked: Subagent[] = [];
  for (const s of trace.subagents) {
    if (s.parent_tool_call_id && allTopCallIds.has(s.parent_tool_call_id)) {
      const list = subsByParent.get(s.parent_tool_call_id) ?? [];
      list.push(s);
      subsByParent.set(s.parent_tool_call_id, list);
    } else unlinked.push(s);
  }

  let seq = 0;
  let segment = 0;
  let episode = 0;
  let assistantChars = 0;
  let sawHuman = false;

  const emit = (
    call: ToolCallPart,
    result: ToolMessage | null,
    depth: number,
    ordered: boolean,
  ): void => {
    const raw = result ? partsText(result.content) : "";
    const { text, truncated } = cleanResultText(raw);
    const isError = result?.is_error === true;
    const cmdText = call.kind === "shell" ? extractCommand(call.arguments) : null;
    const command = cmdText ? parseCommand(cmdText) : null;
    const edit = editFromCall(call, command);
    const rejected = result ? isUserRejection(text, { agent, isError }) : false;
    let outcome: Outcome = UNKNOWN;
    if (rejected || !result) outcome = UNKNOWN;
    else if (command && (!edit || command.check)) {
      outcome = evaluateShell({
        text,
        isError,
        reliableFlag: reliableErrorFlag,
        masked: command.masked,
        truncated,
        background: command.background,
        watch: command.watch,
        check: command.check?.category ?? null,
      });
    } else if (edit) {
      outcome = edit.viaShell
        ? evaluateShell({
            text,
            isError,
            reliableFlag: reliableErrorFlag,
            masked: false,
            truncated,
            background: false,
            watch: false,
            check: null,
          })
        : evaluateEdit({ text, isError, hasResult: true });
    } else if (isError) {
      outcome = { status: "fail", exitCode: null, evidence: "the tool reported an error" };
    } else if (reliableErrorFlag) {
      outcome = { status: "pass", exitCode: null, evidence: null };
    }
    const codeEdit =
      (edit?.files.some((f) => isCodePath(f.path)) ?? false) && outcome.status !== "fail";
    events.push({
      seq: seq++,
      depth,
      episode,
      ordered,
      segment,
      call,
      result,
      resultText: text,
      truncated,
      command,
      edit,
      codeEdit,
      outcome,
      rejected,
      linkedPoll: false,
    });
  };

  const walkSub = (s: Subagent, depth: number, ordered: boolean): void => {
    const results = indexResults(s.messages);
    for (const m of s.messages) {
      if (m.role === "event" && m.event === "compaction") segment++;
      if (m.role !== "assistant") continue;
      for (const p of m.content) {
        if (p.type !== "tool_call") continue;
        emit(p, results.get(p.id) ?? null, depth, ordered);
        for (const child of s.subagents.filter((c) => c.parent_tool_call_id === p.id))
          walkSub(child, depth + 1, ordered);
      }
    }
    const childIds = new Set(
      s.messages.flatMap((m) =>
        m.role === "assistant"
          ? m.content.flatMap((p) => (p.type === "tool_call" ? [p.id] : []))
          : [],
      ),
    );
    for (const child of s.subagents)
      if (!child.parent_tool_call_id || !childIds.has(child.parent_tool_call_id))
        walkSub(child, depth + 1, false);
  };

  const results = indexResults(trace.messages);
  let lastT = -1;
  let midInterruptions = 0;
  let pendingInterrupt = false;
  trace.messages.forEach((m, index) => {
    if (typeof m.t === "number") {
      if (m.t + 1000 < lastT && !anomalies.includes("timestamps_out_of_order"))
        anomalies.push("timestamps_out_of_order");
      lastT = Math.max(lastT, m.t);
    }
    if (m.role === "user") {
      const text = humanText(m);
      if (!text) return;
      if (sawHuman) {
        episode++;
        segment++;
      }
      sawHuman = true;
      const afterInterrupt = pendingInterrupt;
      if (pendingInterrupt) midInterruptions++;
      pendingInterrupt = false;
      humans.push({ episode, text, index, afterInterrupt });
      return;
    }
    if (m.role === "event") {
      if (m.event === "compaction") segment++;
      if (m.event === "interrupted") pendingInterrupt = true;
      return;
    }
    if (m.role !== "assistant") return;
    for (const p of m.content) {
      if (p.type === "text") assistantChars += p.text.length;
      if (p.type !== "tool_call") continue;
      emit(p, results.get(p.id) ?? null, 0, true);
      for (const s of subsByParent.get(p.id) ?? []) walkSub(s, 1, true);
    }
  });
  for (const s of unlinked) walkSub(s, 1, false);

  linkCodexSessions(events, { reliableErrorFlag });

  const episodes: Episode[] = [];
  for (let i = 0; i <= episode; i++) {
    const evs = events.filter((e) => e.episode === i);
    const type: EpisodeType = evs.some((e) => e.codeEdit)
      ? "change"
      : evs.length > 0
        ? "investigate"
        : "conversation";
    episodes.push({ index: i, type, prompt: humans.find((h) => h.episode === i)?.text ?? "" });
  }

  return {
    agent,
    reliableErrorFlag,
    events,
    episodes,
    humans,
    midInterruptions,
    messages: trace.messages,
    assistantChars,
    outputTokens: trace.usage.output_tokens,
    anomalies,
  };
}

const RUNNING_RE = /Process running with session ID (\d+)/i;

/**
 * Codex long-running commands return "Process running with session ID N" and report their exit
 * code later through `write_stdin` polls. Attribute the final output back to the command.
 */
function linkCodexSessions(events: ToolEvent[], opts: { reliableErrorFlag: boolean }): void {
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    const m = e.command ? RUNNING_RE.exec(e.resultText) : null;
    if (!m) continue;
    const id = m[1];
    let combined = e.resultText;
    let truncated = e.truncated;
    for (let j = i + 1; j < events.length; j++) {
      const p = events[j]!;
      const sid = p.call.arguments.session_id ?? p.call.arguments.sessionId;
      if (!/write_stdin|poll/.test(p.call.name) || String(sid) !== id) continue;
      p.linkedPoll = true;
      p.outcome = UNKNOWN;
      combined = `${combined}\n${p.resultText}`;
      truncated = truncated || p.truncated;
      if (/Process exited with code -?\d+/i.test(p.resultText)) {
        const exit = /Process exited with code -?\d+/i.exec(p.resultText)![0];
        e.outcome = evaluateShell({
          text: `${exit}\n${combined}`,
          isError: false,
          reliableFlag: opts.reliableErrorFlag,
          masked: e.command!.masked,
          truncated,
          background: false,
          watch: e.command!.watch,
          check: e.command!.check?.category ?? null,
        });
        break;
      }
    }
    if (e.outcome.status !== "unknown" && !/Process exited/i.test(combined)) e.outcome = UNKNOWN;
  }
}
