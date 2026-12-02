import type { RedactionCategory, ReplacementShape, Trace } from "@traces-host/format";

/** Values identifying the uploader, collected locally and never uploaded. */
export interface IdentityHints {
  usernames: string[];
  homeDirs: string[];
  hostnames: string[];
  fullNames: string[];
  emails: string[];
  /** Git remote owners/orgs (e.g. "jmarlow", "acme-corp"). */
  gitOwners: string[];
  githubUsername: string | null;
  /** Absolute project root of the session (rewritten to /workspace/project). */
  projectRoot: string | null;
  /**
   * Other working directories of the session (worktrees, `/srv/<client>` checkouts), rewritten
   * to /workspace/project-2, -3… Optional: older callers don't pass it.
   */
  extraRoots?: string[];
  /** User denylist terms from redact.toml. */
  deny: string[];
  /** User allowlist terms (never redacted). */
  allow: string[];
}

export function emptyHints(): IdentityHints {
  return {
    usernames: [],
    homeDirs: [],
    hostnames: [],
    fullNames: [],
    emails: [],
    gitOwners: [],
    githubUsername: null,
    projectRoot: null,
    deny: [],
    allow: [],
  };
}

export type NerLabel =
  | "person"
  | "org"
  | "location"
  | "email"
  | "phone"
  | "address"
  | "account"
  | "url"
  | "date"
  | "secret";

export interface NerEntity {
  start: number;
  end: number;
  label: NerLabel;
  score: number;
}

/** Pluggable named-entity backend (implemented by @traces-host/redact-ner). */
export interface NerBackend {
  /** e.g. "bert-base-NER@int8" or "openai/privacy-filter@q4". */
  name: string;
  /** Labels this backend can produce. */
  labels: NerLabel[];
  detect(texts: string[]): Promise<NerEntity[][]>;
}

export interface RedactOptions {
  hints: IdentityHints;
  /** Keep the project folder name in rewritten paths. Default false (/workspace/project). */
  keepProjectName?: boolean;
  ner?: NerBackend | null;
  /**
   * The user turned NER off on purpose (`--no-ner`, RPC `ner: false`, redact.toml `ner = false`).
   * A run without `ner` is flagged `ner_disabled` (info) when this is set, otherwise `ner_not_run`
   * (high): the models were missing, declined or couldn't load.
   */
  nerOptOut?: boolean;
  /** Minimum NER confidence. Default 0.85. */
  nerThreshold?: number;
  /** Max bytes of natural-language text sent to NER per trace. Default 2 MB. */
  maxNerBytes?: number;
  /** "client" (CLI) or "server" (worker re-scan). */
  mode: "client" | "server";
  /** Max tool result size in bytes before truncation. Default 64 KB. */
  maxToolResultBytes?: number;
}

export interface RiskFlag {
  code: string;
  severity: "info" | "warn" | "high";
  message: string;
}

export interface Finding {
  category: RedactionCategory;
  /** Rule id, e.g. "aws-access-key", "entropy", "email". */
  rule: string;
  start: number;
  end: number;
  /** Typed placeholder label, e.g. "SECRET_AWS_ACCESS_KEY", "EMAIL". */
  label: string;
  confidence: "high" | "medium" | "low";
}

export interface VerificationFinding {
  category: RedactionCategory;
  rule: string;
  field: string;
  /** Masked preview, e.g. "sk-a…(40 chars)". Never the full value. */
  preview: string;
}

export interface RedactionReport {
  redactorVersion: string;
  mode: "client" | "server";
  counts: Partial<Record<RedactionCategory, number>>;
  riskFlags: RiskFlag[];
  verification: { passed: boolean; findings: VerificationFinding[] };
  ner: { backend: string | null; bytesScanned: number; skippedBytes: number };
  /**
   * Format-only shapes of the redacted values (prior passes merged in, pruned to placeholders
   * present in the output). Keyed by placeholder.
   */
  shapes?: Record<string, ReplacementShape>;
}

export interface RedactResult {
  trace: Trace;
  report: RedactionReport;
  /** True when verification failed: the trace must not be uploaded/published. */
  blocked: boolean;
}

/**
 * Regex matching every placeholder the redactor emits (for UI highlighting):
 * `[REDACTED_EMAIL_1]`, `[REDACTED_SECRET_AWS_ACCESS_KEY_2]`, and the file form
 * `[REDACTED_FILE_CONTENT: .env]`.
 */
export const PLACEHOLDER_RE = /\[REDACTED_[A-Z0-9_]+(?:: [^\]\n]{1,80})?\]/g;
