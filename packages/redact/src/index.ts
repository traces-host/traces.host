import { compileHints } from "./detect/hints.js";
import { Scanner } from "./scan.js";
import { emptyHints, type Finding, type IdentityHints } from "./types.js";

/** Replaces every occurrence of the given strings with [REDACTED_MANUAL_n] (web review tool). */
export { applyManualRedactions } from "./manual.js";
/** Node-only: OS user, home, hostname, full name, git config identities, remotes. */
export { type CollectHintsOptions, collectIdentityHints } from "./node/hints.js";
/** Full pipeline: hints → sensitive files → secrets → entropy → PII → paths → NER → metadata → verification. */
export { redactTrace, verifyTrace } from "./pipeline.js";
export { type RuleStats, ruleStats } from "./rules/engine.js";
/** Synthetic replacements for placeholders (training-ready output). Also at ./surrogates. */
export {
  applySurrogates,
  type FileContentPolicy,
  SURROGATE_VERSION,
  type SurrogateOptions,
  type SurrogateResult,
} from "./surrogates/index.js";
export * from "./types.js";
export { REDACTOR_VERSION } from "./version.js";

const GIT_TEXT_RE = /\bgit\s|\bcommit\b/i;

/** Runs all deterministic detectors over a string (no replacement). Findings do not overlap. */
export function scanText(text: string, hints?: IdentityHints): Finding[] {
  const scanner = new Scanner(compileHints(hints ?? emptyHints()));
  const { accepted } = scanner.scan(text, { gitContext: GIT_TEXT_RE.test(text) });
  return accepted.map((d) => ({
    category: d.category,
    rule: d.rule,
    start: d.start,
    end: d.end,
    label: d.label,
    confidence: d.confidence,
  }));
}
