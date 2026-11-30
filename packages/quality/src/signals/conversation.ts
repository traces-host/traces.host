/** S6, S7, S10, S11: user feedback, how the session ended, prompt clarity, redaction density. */
import { type Message, PLACEHOLDER_PATTERN, type Subagent, type Trace } from "@traces-host/format";
import { asciiLetterShare, humanText, partsText } from "../text.js";
import { measured, notApplicable, type Signal, unavailable } from "./shared.js";

/** High-precision English phrases a user types when the agent got something wrong. */
const CORRECTION_RES = [
  /\b(?:that'?s|this is|it'?s) (?:wrong|incorrect|not right|broken|not what i (?:asked|wanted|meant))\b/,
  /\b(?:doesn'?t|does not|didn'?t|did not|still (?:doesn'?t|does not|isn'?t|is not)) work/,
  /\bstill (?:failing|broken|fails|erroring|wrong|the same|not working|getting (?:the same|an?) error)\b/,
  /\b(?:you|u) (?:broke|deleted|removed|messed up|ruined|reverted|ignored)\b/,
  /\b(?:undo|revert|roll ?back) (?:that|this|it|those|these|the change|your change|everything)\b/,
  /^(?:no|nope)[,.!]?\s+(?:that|this|it|you|not|don'?t|wrong|stop)\b/,
  /^(?:stop|wait)[,.!]/,
  /\bnot what i (?:asked|wanted|meant)\b/,
  /\bwhy (?:did|would) you\b/,
  /\bdon'?t (?:do|change|touch|delete|modify|remove) (?:that|this|it|those)\b/,
  /\b(?:wrong|incorrect) (?:file|approach|function|place|answer)\b/,
  /\bthat (?:didn'?t|did not) (?:fix|help|change|work)\b/,
];
const PRAISE_RE =
  /\b(?:works|working|fixed) (?:now|great|perfectly)\b|\b(?:perfect|awesome|great job|nice work|nice job|well done|lgtm|looks good|that did it|that fixed it|that worked|thank(?:s| you))\b/;

const isCorrection = (text: string) => {
  const t = text.slice(0, 500).toLowerCase();
  return CORRECTION_RES.some((re) => re.test(t));
};
const isPraise = (text: string) => {
  const t = text.slice(0, 300).toLowerCase();
  return PRAISE_RE.test(t) && !isCorrection(text);
};

/** S6: corrections, redirects and rejected tool calls from the user; thanks at the end. */
export const userFeedback: Signal = (tl) => {
  const followUps = tl.humans.slice(1);
  const rejections = tl.events.filter((e) => e.rejected).length;
  if (followUps.length === 0 && tl.midInterruptions === 0 && rejections === 0) {
    return notApplicable("user_feedback");
  }
  const english = asciiLetterShare(tl.humans.map((h) => h.text).join(" ")) >= 0.6;
  if (!english && tl.midInterruptions === 0 && rejections === 0) {
    return unavailable(
      "user_feedback",
      "Follow-up messages are not in English, so corrections could not be detected",
    );
  }
  const corrections = english
    ? followUps.filter((h) => !h.afterInterrupt && isCorrection(h.text)).length
    : 0;
  const praise = english && followUps.slice(-2).some((h) => isPraise(h.text));
  const value =
    -0.35 * (corrections + tl.midInterruptions) -
    0.2 * Math.min(rejections, 3) +
    (praise ? 0.3 : 0);
  const parts: string[] = [];
  if (corrections) parts.push(`the user corrected the agent ${corrections} time(s)`);
  if (tl.midInterruptions) parts.push(`interrupted it ${tl.midInterruptions} time(s)`);
  if (rejections) parts.push(`declined ${rejections} tool call(s)`);
  if (praise) parts.push("the user confirmed the result at the end");
  const detail = parts.length ? parts.join(", ").replace(/^./, (c) => c.toUpperCase()) : null;
  return measured("user_feedback", value, detail);
};

const IGNORED_EVENTS = new Set(["info", "model_change", "mode_change", "compaction"]);

/** S7: whether the session ended cleanly, was abandoned, interrupted or cut off. */
export const ending: Signal = (tl) => {
  const msgs = tl.messages;
  const answered = new Set<string>();
  for (const m of msgs) if (m.role === "tool") answered.add(m.tool_call_id);
  let i = msgs.length - 1;
  for (; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "event" && IGNORED_EVENTS.has(m.event)) continue;
    if (m.role === "assistant" && m.content.length === 0) continue;
    if (m.role === "user" && !humanText(m)) continue;
    break;
  }
  if (i < 0) return unavailable("ending");
  const m = msgs[i]!;
  switch (m.role) {
    case "event":
      if (m.event === "interrupted")
        return measured("ending", -1, "The session ended with the user interrupting the agent");
      return measured("ending", -1, "The session ended with an error");
    case "assistant": {
      const pending = m.content.some((p) => p.type === "tool_call" && !answered.has(p.id));
      if (pending)
        return measured("ending", -1, "The session was cut off while a tool call was running");
      const replied = m.content.some((p) => p.type === "text" && p.text.trim());
      return replied
        ? measured("ending", 0.2, "The agent finished with a reply")
        : measured("ending", 0, null);
    }
    case "tool":
      return measured(
        "ending",
        -0.6,
        "The session stopped right after a tool result, before the agent replied",
      );
    case "user":
      return isPraise(humanText(m))
        ? measured("ending", 0, "The user closed the session with thanks")
        : measured("ending", -0.6, "The last user message was never answered");
  }
};

const ERROR_LOG_RE =
  /Traceback \(most recent call last\)|^\s+at \S+ \(|\b(?:Error|Exception):\s|\bpanic:|\bFAIL\b|error\[E\d+\]|error TS\d+/m;
const PATH_RE = /(?:^|[\s`'"(])(?:\.{0,2}\/)?[\w@.-]+\/[\w./@-]+\.\w{1,6}\b|`[\w./-]+\.\w{1,6}`/;
const CRITERIA_RE =
  /\b(?:should|must|expected|expect|acceptance|so that|make sure|ensure|instead of|without breaking)\b/i;
const LIST_RE = /^\s*(?:[-*]|\d+[.)])\s+\S.*\n\s*(?:[-*]|\d+[.)])\s+\S/m;

function askedClarifyingQuestion(messages: Message[], from: number, to: number): boolean {
  for (let i = from + 1; i < to; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    if (m.content.some((p) => p.type === "tool_call" && p.kind === "ask_user")) return true;
    const text = partsText(m.content).trim();
    if (text.endsWith("?") && !m.content.some((p) => p.type === "tool_call")) return true;
  }
  return false;
}

/** S10: a prompt with context (error output, files, acceptance criteria) vs. a few words. */
export const promptClarity: Signal = (tl) => {
  const first = tl.humans[0];
  if (!first)
    return unavailable("prompt_clarity", "No human-written prompt (for example a resumed session)");
  const text = first.text;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (text.length < 20 && words < 4) {
    const next = tl.humans[1]?.index ?? tl.messages.length;
    const clarified =
      askedClarifyingQuestion(tl.messages, first.index, next) ||
      tl.events.some((e) => e.episode === 0 && e.call.kind === "ask_user" && e.result);
    return clarified
      ? measured("prompt_clarity", 0, "A short prompt, but the agent asked a clarifying question")
      : measured("prompt_clarity", -1, "A very short prompt with little context");
  }
  const found: string[] = [];
  if (/```/.test(text) || ERROR_LOG_RE.test(text)) found.push("code or error output");
  if (PATH_RE.test(text)) found.push("file references");
  if (CRITERIA_RE.test(text) || LIST_RE.test(text)) found.push("expected behavior");
  if (found.length === 0) return measured("prompt_clarity", 0, null);
  return measured(
    "prompt_clarity",
    Math.min(1, 0.5 * found.length),
    `The prompt includes ${found.join(", ")}`,
  );
};

const FILE_CONTENT_ONLY_RE = /^\[REDACTED_FILE_CONTENT: [^\]]+\]$/;

function visitStrings(
  messages: Message[],
  subagents: Subagent[],
  fn: (s: string, toolResult: boolean) => void,
) {
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const p of m.content) {
        if (p.type === "text" || p.type === "reasoning") fn(p.text, false);
        else if (p.type === "tool_call") fn(JSON.stringify(p.arguments), false);
      }
    } else if (m.role === "tool") fn(partsText(m.content), true);
    else if (m.role === "user" || m.role === "event") fn(partsText(m.content), false);
  }
  for (const s of subagents) visitStrings(s.messages, s.subagents, fn);
}

/** S11: heavy redaction makes a trace hard to learn from. */
export const redaction: Signal = (_tl, trace: Trace) => {
  const placeholderRe = new RegExp(PLACEHOLDER_PATTERN.source, "g");
  let chars = 0;
  let placeholders = 0;
  let results = 0;
  let fileOnly = 0;
  visitStrings(trace.messages, trace.subagents, (s, toolResult) => {
    chars += s.length;
    placeholders += s.match(placeholderRe)?.length ?? 0;
    if (toolResult) {
      results++;
      if (FILE_CONTENT_ONLY_RE.test(s.trim())) fileOnly++;
    }
  });
  if (chars === 0) return notApplicable("redaction");
  const density = (placeholders * 1000) / chars;
  const fileShare = results ? fileOnly / results : 0;
  const high = trace.redaction?.risk_flags?.filter((f) => f.severity === "high").length ?? 0;
  const penalty = Math.min(1, Math.max(density / 4, fileShare * 2) + 0.3 * high);
  if (penalty < 0.05) return measured("redaction", 0, null);
  const parts: string[] = [];
  if (density >= 0.2) parts.push(`${density.toFixed(1)} redactions per 1,000 characters`);
  if (fileOnly) parts.push(`${fileOnly} tool result(s) fully redacted`);
  if (high) parts.push(`${high} high-severity risk flag(s)`);
  return measured("redaction", -penalty, `Heavily redacted: ${parts.join(", ")}`);
};
