import { basename } from "node:path";
import { emptyHints, type IdentityHints, scanText } from "@traces-host/redact";
import { sha256Hex } from "../util/hash.js";

/**
 * Cheap redaction for on-screen display (picker titles, project names) so screenshots don't
 * leak identity hints, denylisted terms or secrets. The upload path always runs the full
 * redactor; this is only for the UI.
 */
export class DisplayRedactor {
  readonly hints: IdentityHints;
  readonly key: string;

  constructor(
    hints: IdentityHints = emptyHints(),
    readonly keepProjectName = false,
  ) {
    this.hints = { ...hints, projectRoot: null };
    this.key = sha256Hex(JSON.stringify([this.hints, keepProjectName])).slice(0, 16);
  }

  /** Redacts free text. `projectRoot` lets paths inside the session's project collapse nicely. */
  text(input: string, projectRoot: string | null = null): string {
    if (!input) return input;
    const hints = projectRoot ? { ...this.hints, projectRoot } : this.hints;
    const findings = scanText(input, hints);
    if (findings.length === 0) return input;
    let out = "";
    let pos = 0;
    for (const f of [...findings].sort((a, b) => a.start - b.start)) {
      if (f.start < pos) continue;
      out += input.slice(pos, f.start);
      out += this.#replacement(f.label, projectRoot);
      pos = f.end;
    }
    return out + input.slice(pos);
  }

  /** Project column: basename of the project root, itself redacted. */
  project(projectRoot: string | null): string {
    if (!projectRoot) return "";
    const name = basename(projectRoot.replace(/[\\/]+$/, ""));
    if (!name) return "";
    const homeNames = this.hints.homeDirs.map((h) => basename(h).toLowerCase());
    if (homeNames.includes(name.toLowerCase())) return "~";
    return this.text(name);
  }

  #replacement(label: string, projectRoot: string | null): string {
    if (label === "HOME_PATH") return "~";
    if (label === "PROJECT_ROOT") {
      if (this.keepProjectName && projectRoot)
        return `/workspace/${this.text(basename(projectRoot))}`;
      return "/workspace/project";
    }
    return `[${label}]`;
  }
}
