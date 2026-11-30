/** S1–S3: whether changes were checked, whether the session ended amid failures, recoveries. */
import type { ToolEvent } from "../timeline.js";
import {
  commandLabel,
  episodeAggregate,
  familyOf,
  isMeaningfulFailure,
  measured,
  notApplicable,
  type Signal,
  unavailable,
} from "./shared.js";

function lastKnownByCategory(checks: ToolEvent[]): ToolEvent[] {
  const byCat = new Map<string, ToolEvent>();
  for (const c of checks) {
    if (c.outcome.status === "unknown" || c.rejected) continue;
    byCat.set(c.command!.check!.category, c);
  }
  return [...byCat.values()];
}

/** Latest seq at which each family succeeded (O(n) instead of a scan per failure). */
function lastPassByFamily(ordered: ToolEvent[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const g of ordered) if (g.outcome.status === "pass") out.set(familyOf(g), g.seq);
  return out;
}

const resolvedLater = (f: ToolEvent, lastPass: Map<string, number>) =>
  (lastPass.get(familyOf(f)) ?? -1) > f.seq;

function withEvidence(e: ToolEvent): string {
  return e.outcome.evidence ? ` (${e.outcome.evidence})` : "";
}

/** S1: a test/build/type check ran after the last code edit, and its latest result. */
export const verified: Signal = (tl) => {
  const changeEpisodes = tl.episodes.filter((ep) => ep.type === "change");
  if (changeEpisodes.length === 0) return notApplicable("verified");
  if (tl.anomalies.includes("timestamps_out_of_order")) {
    return unavailable(
      "verified",
      "Message timestamps are out of order, so check order is unclear",
    );
  }
  const ordered = tl.events.filter((e) => e.ordered);
  const values: (number | null)[] = [];
  let detail: string | null = null;
  let unclear: string | null = null;
  for (const ep of changeEpisodes) {
    const edits = ordered.filter((e) => e.episode === ep.index && e.codeEdit);
    const lastEdit = edits[edits.length - 1];
    if (!lastEdit) {
      values.push(null);
      continue;
    }
    // Checks count until the next code edit, even when the user asked for them in a later turn.
    const nextEdit =
      ordered.find((e) => e.seq > lastEdit.seq && e.codeEdit && e.episode !== ep.index)?.seq ??
      Number.POSITIVE_INFINITY;
    const window = ordered.filter((e) => e.seq > lastEdit.seq && e.seq < nextEdit);
    const checks = window.filter((e) => e.command?.check && !e.rejected && !e.linkedPoll);
    const latest = lastKnownByCategory(checks);
    if (latest.length > 0) {
      const failed = latest.find((c) => c.outcome.status === "fail");
      if (failed) {
        values.push(-1);
        detail = `\`${commandLabel(failed)}\` failed after the last code edit${withEvidence(failed)}`;
      } else {
        const passed = latest[latest.length - 1]!;
        values.push(1);
        detail = `\`${commandLabel(passed)}\` passed after the last code edit${withEvidence(passed)}`;
      }
      continue;
    }
    const unorderedChecks = tl.events.some(
      (e) => !e.ordered && e.episode === ep.index && e.command?.check,
    );
    if (checks.length > 0 || unorderedChecks) {
      values.push(null);
      unclear =
        checks.length > 0
          ? `\`${commandLabel(checks[checks.length - 1]!)}\` ran after the last edit, but its result is unclear`
          : "A subagent ran checks, but when relative to the last edit is unknown";
      continue;
    }
    // An unrecognized command may be the project's own check script: don't penalize.
    const unrecognized = window.some(
      (e) => e.command && !e.command.probe && !e.edit && !e.rejected && !e.linkedPoll,
    );
    if (unrecognized) {
      values.push(null);
      unclear =
        "Commands ran after the last edit, but none is a recognized test, build or type check";
      continue;
    }
    values.push(-0.4);
    detail = "No test, build or type check ran after the last code edit";
  }
  const v = episodeAggregate(values);
  if (v === null) return unavailable("verified", unclear);
  return measured("verified", v, detail);
};

/** S2: the final working episode ends with checks or commands still failing. */
export const unresolvedFailures: Signal = (tl) => {
  const last = [...tl.episodes]
    .reverse()
    .find((ep) => tl.events.some((e) => e.episode === ep.index));
  if (!last) return notApplicable("unresolved_failures");
  const evs = tl.events.filter((e) => e.episode === last.index && e.ordered && !e.linkedPoll);
  const known = evs.filter(
    (e) =>
      e.outcome.status !== "unknown" && !e.rejected && !e.command?.probe && (e.command || e.edit),
  );
  if (known.length === 0) {
    return unavailable(
      "unresolved_failures",
      "The outcomes of the final commands are not recorded",
    );
  }
  const failedChecks = lastKnownByCategory(evs.filter((e) => e.command?.check)).filter(
    (c) => c.outcome.status === "fail",
  );
  if (failedChecks.length > 0) {
    const f = failedChecks[failedChecks.length - 1]!;
    return measured(
      "unresolved_failures",
      -1,
      `The session ended with \`${commandLabel(f)}\` still failing${withEvidence(f)}`,
    );
  }
  const lastPass = lastPassByFamily(tl.events.filter((e) => e.ordered));
  const unresolved = evs.filter(
    (f) => isMeaningfulFailure(f) && !f.command?.check && !resolvedLater(f, lastPass),
  );
  if (unresolved.length > 0) {
    const f = unresolved[unresolved.length - 1]!;
    const what =
      f.edit && !f.command
        ? `an edit to ${f.edit.files[0]?.path || "a file"}`
        : `\`${commandLabel(f)}\``;
    return measured(
      "unresolved_failures",
      -Math.min(0.6, 0.3 * unresolved.length),
      `${unresolved.length} failure(s) near the end were never resolved, e.g. ${what}`,
    );
  }
  return measured("unresolved_failures", 0.1, "The final commands succeeded");
};

/** S3: failures followed later by a success of the same kind (debugging that worked). */
export const recovered: Signal = (tl) => {
  const ordered = tl.events.filter((e) => e.ordered);
  const failures = ordered.filter(isMeaningfulFailure);
  if (failures.length === 0) return notApplicable("recovered");
  const lastPass = lastPassByFamily(ordered);
  const families = new Map<string, ToolEvent>();
  for (const f of failures) {
    const fam = familyOf(f);
    if (!families.has(fam) && resolvedLater(f, lastPass)) families.set(fam, f);
  }
  if (families.size === 0) {
    return measured("recovered", 0, "Failures were not followed by a successful retry");
  }
  const example = [...families.values()][0]!;
  return measured(
    "recovered",
    Math.min(1, 0.5 * families.size),
    `Recovered from ${families.size} kind(s) of failure, e.g. \`${commandLabel(example)}\``,
  );
};
