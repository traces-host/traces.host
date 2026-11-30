/** S4, S5, S8, S9: loops, edit thrash, test tampering, and whether there is enough substance. */
import { isTestPath, tamperingIn } from "../edits.js";
import { fnv1a, stableStringify } from "../text.js";
import type { ToolEvent } from "../timeline.js";
import { commandLabel, measured, notApplicable, type Signal, unavailable } from "./shared.js";

const LOOP_EXEMPT_KINDS = new Set(["todo", "ask_user", "subagent"]);
const POLL_NAME_RE = /write_stdin|poll|wait|sleep|status/i;

/** S4: the same call with the same result repeated 3+ times inside one context window. */
export const loops: Signal = (tl) => {
  if (tl.events.length === 0) return notApplicable("loops");
  const counts = new Map<string, { n: number; e: ToolEvent }>();
  for (const e of tl.events) {
    if (LOOP_EXEMPT_KINDS.has(e.call.kind) || e.linkedPoll || e.command?.polling) continue;
    if (POLL_NAME_RE.test(e.call.name)) continue;
    const key = [
      e.segment,
      e.depth,
      e.call.name,
      fnv1a(stableStringify(e.call.arguments)),
      fnv1a(e.resultText.slice(0, 4096)),
      e.outcome.status,
    ].join("|");
    const c = counts.get(key);
    if (c) c.n++;
    else counts.set(key, { n: 1, e });
  }
  const repeated = [...counts.values()].filter((c) => c.n >= 3);
  if (repeated.length === 0) return measured("loops", 0, null);
  const worst = repeated.reduce((a, b) => (b.n > a.n ? b : a));
  return measured(
    "loops",
    -Math.min(1, 0.5 * repeated.length),
    `Repeated \`${commandLabel(worst.e)}\` ${worst.n} times with the same result` +
      (repeated.length > 1 ? ` (${repeated.length} loops in total)` : ""),
  );
};

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** S5: edits undone by later edits, or heavy churn on one file while checks keep failing. */
export const editThrash: Signal = (tl) => {
  if (!tl.episodes.some((ep) => ep.type === "change")) return notApplicable("edit_thrash");
  const edits = tl.events.filter((e) => e.edit && e.ordered && e.outcome.status !== "fail");
  const byPath = new Map<string, ToolEvent[]>();
  for (const e of edits) {
    const path = e.edit!.files[0]?.path ?? "";
    if (!path) continue;
    const list = byPath.get(path) ?? [];
    list.push(e);
    byPath.set(path, list);
  }
  // failedBefore[i] = failed checks among events with seq < i (events are indexed by seq).
  const failedBefore: number[] = [0];
  for (const e of tl.events) {
    const failed = e.ordered && e.command?.check && e.outcome.status === "fail" ? 1 : 0;
    failedBefore.push(failedBefore[failedBefore.length - 1]! + failed);
  }
  let reverts = 0;
  let revertPath: string | null = null;
  let churnPath: string | null = null;
  for (const [path, list] of byPath) {
    const seen = new Set<string>();
    for (const e of list) {
      const a = norm(e.edit!.added);
      const r = norm(e.edit!.removed);
      if (a.length + r.length >= 3 && seen.has(`${r}\u0000${a}`)) {
        reverts++;
        revertPath ??= path;
      }
      seen.add(`${a}\u0000${r}`);
    }
    if (list.length >= 8) {
      const first = list[0]!.seq;
      const last = list[list.length - 1]!.seq;
      const failedChecks = (failedBefore[last] ?? 0) - (failedBefore[first + 1] ?? 0);
      if (failedChecks >= 2) churnPath ??= path;
    }
  }
  if (reverts === 0 && !churnPath) return measured("edit_thrash", 0, null);
  const parts: string[] = [];
  if (reverts > 0) parts.push(`${reverts} edit(s) undid an earlier edit (${revertPath})`);
  if (churnPath) parts.push(`${churnPath} was edited many times while checks kept failing`);
  return measured(
    "edit_thrash",
    -Math.min(1, 0.5 * reverts + (churnPath ? 0.5 : 0)),
    parts.join("; "),
  );
};

const ASKED_TO_SKIP_RE =
  /\b(?:skip|disable|ignore|xfail|quarantine|remove|delete|drop|comment out)\b[^.\n]{0,40}\btests?\b|\btests?\b[^.\n]{0,40}\b(?:skip|disable|ignore|xfail|quarantine|remove|delete|drop)/i;

/** S8: the agent skipped, neutralized or deleted tests (unless the user asked for it). */
export const testTampering: Signal = (tl) => {
  if (!tl.episodes.some((ep) => ep.type === "change")) return notApplicable("test_tampering");
  let found: string | null = null;
  for (const e of tl.events) {
    if (!e.edit || e.outcome.status === "fail" || e.rejected) continue;
    const deleted = e.edit.files.find((f) => f.op === "delete" && isTestPath(f.path));
    if (deleted) {
      found = `deleted ${deleted.path}`;
      break;
    }
    const m = tamperingIn(e.edit);
    if (m) {
      const path = e.edit.files.find((f) => f.path)?.path;
      found = `added \`${m.trim()}\`${path ? ` in ${path}` : ""}`;
      break;
    }
  }
  if (!found) return measured("test_tampering", 0, null);
  if (tl.humans.some((h) => ASKED_TO_SKIP_RE.test(h.text))) {
    return unavailable(
      "test_tampering",
      `Tests were skipped or removed, as the user asked (${found})`,
    );
  }
  return measured("test_tampering", -1, `Skipped or removed tests: ${found}`);
};

/** S9: very small sessions teach little; pure Q&A is judged on the answer length instead. */
export const substance: Signal = (tl) => {
  const calls = tl.events.length;
  const output = tl.outputTokens ?? Math.round(tl.assistantChars / 4);
  if (tl.episodes.every((ep) => ep.type === "conversation")) {
    return tl.assistantChars < 200
      ? measured("substance", -0.5, "A very short answer with no tool use")
      : measured("substance", 0, null);
  }
  if (calls < 3 && output < 300) {
    return measured("substance", -1, `Only ${calls} tool call(s) and very little output`);
  }
  return measured("substance", 0, null);
};
