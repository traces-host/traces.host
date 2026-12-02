import {
  type Detection,
  NO_TRUSTED_PLACEHOLDERS,
  placeholderSpans,
  type TrustedPlaceholders,
} from "./detect/common.js";
import { detectEntropy } from "./detect/entropy.js";
import type { CompiledHints } from "./detect/hints.js";
import { modelDetections } from "./detect/names.js";
import {
  detectGitPeople,
  detectGitRemotes,
  detectHomePaths,
  detectInternalHosts,
  detectServerRoots,
  detectShas,
  detectTildeUsers,
} from "./detect/paths.js";
import { detectNumericPii, detectPii } from "./detect/pii.js";
import { resolveDetections } from "./resolve.js";
import { scanSecrets } from "./rules/engine.js";

export interface ScanContext {
  /** The whole string is output of / arguments to a git command (enables short-SHA detection). */
  gitContext?: boolean;
  /** File the text came from (enables path-scoped upstream rules). */
  filePath?: string;
  /** Only identity hints and paths (used for tool names). */
  hintsOnly?: boolean;
  /** The text is a model id (see `modelDetections`). */
  model?: boolean;
  /** The text is an integer argument in decimal (see StringContext.numeric). */
  numeric?: boolean;
  /** Key path of the argument the text belongs to (`contact.phone`), for numeric checks. */
  argName?: string;
}

const PERSONA_LABELS = new Set(["EMAIL", "PERSON", "USERNAME", "GIT_OWNER"]);

/** Runs every deterministic detector over one string. */
export class Scanner {
  constructor(readonly hints: CompiledHints) {}

  detect(text: string, ctx: ScanContext = {}): Detection[] {
    const out: Detection[] = [];
    if (text.length === 0) return out;
    const hints = this.hints;
    if (ctx.numeric) {
      // Hints and digit-only PII; any finding replaces the whole number.
      hints.detectTerms(text, out);
      for (const d of out) {
        d.start = 0;
        d.end = text.length;
      }
      detectNumericPii(text, ctx.argName ?? "", out);
      return hints.isAllowed(text) ? [] : out;
    }
    hints.detectPaths(text, out);
    hints.detectTerms(text, out);
    if (!ctx.hintsOnly) {
      for (const d of scanSecrets(text, { filePath: ctx.filePath })) out.push(d);
      detectHomePaths(text, hints, out);
      detectTildeUsers(text, out);
      detectServerRoots(text, out);
      detectGitRemotes(text, hints, out);
      detectGitPeople(text, ctx.gitContext ?? false, out);
      detectPii(text, out);
      detectInternalHosts(text, out);
      detectShas(text, ctx.gitContext ?? false, out);
      detectEntropy(text, out);
    }
    // Generic detectors (email, NER, git remotes) may win over the identity hint for the same
    // value; keep the "uploader's own identity" marker so synthetic personas stay coherent.
    for (const d of out) {
      if (d.persona || !PERSONA_LABELS.has(d.label)) continue;
      if (hints.termFor(text.slice(d.start, d.end).replace(/%40/gi, "@"))?.persona)
        d.persona = true;
    }
    const kept = ctx.model ? modelDetections(text, out) : out;
    if (hints.allow.size === 0) return kept;
    return kept.filter((d) => !hints.isAllowed(text.slice(d.start, d.end)));
  }

  /** Detects and resolves overlaps (trusted placeholders are never re-detected). */
  scan(
    text: string,
    ctx: ScanContext = {},
    trusted: TrustedPlaceholders = NO_TRUSTED_PLACEHOLDERS,
  ): { accepted: Detection[]; dropped: number } {
    return resolveDetections(this.detect(text, ctx), placeholderSpans(text, trusted));
  }
}
