import type { Trace } from "@traces-host/format";
import { parseSession, type SessionRef } from "@traces-host/parsers";
import {
  collectIdentityHints,
  type IdentityHints,
  type NerBackend,
  type NerEntity,
  REDACTOR_VERSION,
  type RedactionReport,
  redactTrace,
} from "@traces-host/redact";
import { sha256Hex } from "../util/hash.js";
import { debug } from "../util/log.js";
import type { RedactConfig, Strength } from "./config.js";
import { DisplayRedactor } from "./display.js";
import { sessionKey } from "./sessions.js";
import { sourceKeyHash } from "./state.js";

/** A local NER model, as named inside the CLI. */
export type NerModelKey = "small" | "large";

export interface NerModelInfo {
  key: NerModelKey;
  /** Model id in @traces-host/redact-ner. */
  id: "bert-base-ner" | "privacy-filter";
  /** Display name, e.g. "bert-base-NER". */
  name: string;
  /** Approximate download size shown before asking (the exact size comes from the model spec). */
  approxMb: number;
  /** What it finds, for prompts. */
  detects: string;
  /** Extra resource warning shown before downloading, if any. */
  resourceNote: string | null;
}

/**
 * The local NER models. Redaction happens only on the user's machine, so the models picked by
 * the strength are the only name/PII models a trace ever passes through.
 */
export const NER_MODELS: Record<NerModelKey, NerModelInfo> = {
  small: {
    key: "small",
    id: "bert-base-ner",
    name: "bert-base-NER",
    approxMb: 110,
    detects: "person, organization and location names",
    resourceNote: null,
  },
  large: {
    key: "large",
    id: "privacy-filter",
    name: "openai/privacy-filter",
    approxMb: 950,
    detects:
      "names, emails, phone numbers, addresses, account numbers, private URLs, dates and secrets",
    resourceNote:
      "openai/privacy-filter is slower than bert-base-NER and can use about 4 GB of memory.",
  },
};

export interface StrengthInfo {
  strength: Strength;
  /** Models run at this strength. All of them must be downloaded for NER to run. */
  models: NerModelInfo[];
  /** What the models find together, for prompts. */
  detects: string;
}

/** Which local NER models each redaction strength runs. */
export const STRENGTH_INFO: Record<Strength, StrengthInfo> = {
  low: {
    strength: "low",
    models: [NER_MODELS.small],
    detects: NER_MODELS.small.detects,
  },
  high: {
    strength: "high",
    models: [NER_MODELS.small, NER_MODELS.large],
    detects:
      "person, organization and location names, emails, phone numbers, addresses, account " +
      "numbers, private URLs, dates and secrets",
  },
};

export function strengthInfo(strength: Strength): StrengthInfo {
  return STRENGTH_INFO[strength];
}

/** Sum of the approximate download sizes, in MB. */
export function approxMb(models: NerModelInfo[]): number {
  return models.reduce((n, m) => n + m.approxMb, 0);
}

/**
 * Runs several NER backends over the same texts and merges what they find. An entity found by
 * more than one backend (same span and label) is kept once, with the higher score; other
 * overlaps are resolved by the redactor like any overlapping detections.
 */
export function combineNerBackends(backends: NerBackend[]): NerBackend {
  if (backends.length === 1) return backends[0]!;
  return {
    name: backends.map((b) => b.name).join(" + "),
    labels: [...new Set(backends.flatMap((b) => b.labels))],
    async detect(texts) {
      const merged = texts.map(() => new Map<string, NerEntity>());
      // One model at a time keeps peak memory near the larger model's, not their sum.
      for (const b of backends) {
        const results = await b.detect(texts);
        merged.forEach((byKey, i) => {
          for (const e of results[i] ?? []) {
            const key = `${e.start}:${e.end}:${e.label}`;
            const prev = byKey.get(key);
            if (!prev || e.score > prev.score) byKey.set(key, e);
          }
        });
      }
      return merged.map((byKey) =>
        [...byKey.values()].sort((a, b) => a.start - b.start || a.end - b.end),
      );
    },
  };
}

export interface PreparedTrace {
  ref: SessionRef;
  sessionKey: string;
  /** sha256(`${agent}:${sessionId}`) */
  keyHash: string;
  /** Redacted canonical trace (what gets uploaded). */
  trace: Trace;
  report: RedactionReport;
  blocked: boolean;
  /** Canonical JSON of `trace` (exact upload body before gzip). */
  json: string;
  /** sha256 of `json`. */
  contentSha256: string;
  /** sha256 of the unredacted canonical JSON (local change detection only). */
  sourceSha256: string;
  /**
   * sha256 of everything besides the session that shaped the redaction (see
   * `redactionFingerprint`). Local change detection only, never uploaded.
   */
  redactionFingerprint: string;
  warnings: string[];
  /** How NER loaded for this run (see RedactionContext). */
  nerStatus: NerStatus;
  /** The user turned NER off on purpose (see RedactionContext). */
  nerOptOut: boolean;
  /** The redaction strength this run used (names the models in "NER required" messages). */
  nerStrength: Strength;
  /**
   * The user accepted publishing a trace whose text didn't all fit in the NER budget
   * (`--allow-partial-ner`, RPC `allowPartialNer`). See `nerRequiredForPublish`.
   */
  allowPartialNer?: boolean;
}

export interface RedactionContextOptions {
  /** How NER loaded for this run. Default: "loaded" with a backend, else "disabled". */
  nerStatus?: NerStatus;
  /**
   * The user turned NER off on purpose: `--no-ner`, RPC `ner: false` or redact.toml
   * `ner = false`. Only then may a trace redacted without NER be published. Default false.
   */
  nerOptOut?: boolean;
  /** The strength this run uses (default: the config's). */
  strength?: Strength;
  /**
   * Publishing a trace flagged `ner_budget_exceeded` is allowed (`--allow-partial-ner`, RPC
   * `allowPartialNer`). Default false.
   */
  allowPartialNer?: boolean;
  /** Test hook. */
  collect?: CollectHints;
}

export type CollectHints = typeof collectIdentityHints;

/** Shared redaction inputs for one CLI run: config, identity hints (cached per project), NER. */
export class RedactionContext {
  #hints = new Map<string, Promise<IdentityHints>>();
  readonly nerStatus: NerStatus;
  readonly nerOptOut: boolean;
  readonly strength: Strength;
  readonly allowPartialNer: boolean;
  private readonly collect: CollectHints;

  constructor(
    readonly config: RedactConfig,
    readonly githubUsername: string | null,
    readonly ner: NerBackend | null,
    opts: RedactionContextOptions = {},
  ) {
    this.nerStatus = ner ? "loaded" : (opts.nerStatus ?? "disabled");
    this.nerOptOut = !ner && (opts.nerOptOut ?? false);
    this.strength = opts.strength ?? config.strength;
    this.allowPartialNer = opts.allowPartialNer ?? false;
    this.collect = opts.collect ?? collectIdentityHints;
  }

  hints(projectRoot: string | null): Promise<IdentityHints> {
    const key = projectRoot ?? "";
    let p = this.#hints.get(key);
    if (!p) {
      p = this.collect({
        projectRoot,
        githubUsername: this.githubUsername,
        deny: this.config.deny,
        allow: this.config.allow,
      });
      this.#hints.set(key, p);
    }
    return p;
  }

  async displayRedactor(): Promise<DisplayRedactor> {
    return new DisplayRedactor(await this.hints(null), this.config.keep_project_name);
  }
}

export interface PrepareOptions {
  /** User-supplied title (redacted like everything else). */
  title?: string;
  parse?: typeof parseSession;
}

/** parse → identity hints → full client-side redaction → canonical JSON + hashes. */
export async function prepareTrace(
  ref: SessionRef,
  ctx: RedactionContext,
  opts: PrepareOptions = {},
): Promise<PreparedTrace> {
  const parsed = await (opts.parse ?? parseSession)(ref);
  const input: Trace = opts.title
    ? { ...parsed.trace, title: opts.title.slice(0, 300) }
    : parsed.trace;
  const sourceSha256 = sha256Hex(JSON.stringify(input));
  const hints: IdentityHints = {
    ...(await ctx.hints(parsed.projectRoot ?? ref.projectPath)),
    // Worktrees and other directories the session also ran in (docs/plans/BETA_READINESS_PLAN.md R8).
    extraRoots: parsed.extraRoots ?? [],
  };
  const result = await redactTrace(input, {
    hints,
    keepProjectName: ctx.config.keep_project_name,
    ner: ctx.ner,
    nerOptOut: ctx.nerOptOut,
    mode: "client",
  });
  const json = JSON.stringify(result.trace);
  const fingerprint = redactionFingerprint({
    hints,
    keepProjectName: ctx.config.keep_project_name,
    ner: ctx.ner,
    nerFailed: result.report.riskFlags.some((f) => f.code === "ner_failed"),
    strength: ctx.strength,
  });
  return {
    ref,
    sessionKey: sessionKey(ref),
    keyHash: sourceKeyHash(ref.agent, ref.sessionId),
    trace: result.trace,
    report: result.report,
    blocked: result.blocked,
    json,
    contentSha256: sha256Hex(json),
    sourceSha256,
    redactionFingerprint: fingerprint,
    warnings: parsed.warnings,
    nerStatus: ctx.nerStatus,
    nerOptOut: ctx.nerOptOut,
    nerStrength: ctx.strength,
    allowPartialNer: ctx.allowPartialNer,
  };
}

export interface RedactionFingerprintInput {
  /** Identity hints, including the redact.toml deny and allow lists. */
  hints: IdentityHints;
  keepProjectName: boolean;
  /** The NER backend that ran, or null when NER was off. */
  ner: Pick<NerBackend, "name" | "labels"> | null;
  /** NER loaded but failed while redacting this trace. */
  nerFailed: boolean;
  strength: Strength;
  /** Default: this build's `REDACTOR_VERSION`. */
  redactorVersion?: string;
}

/**
 * sha256 of the redaction inputs other than the session itself: the redactor version, the NER
 * backend (and whether it ran), the strength, `keep_project_name` and the identity hints (extra
 * working directories included) with the deny/allow lists. Two runs over the same session with the same fingerprint redact it the
 * same way, so a re-upload is skipped only when both `sourceSha256` and this match. Lists are
 * sorted so that collection order doesn't count as a change. Hints never leave the machine; this
 * hash is kept only in the local upload state.
 */
export function redactionFingerprint(input: RedactionFingerprintInput): string {
  const list = (xs: string[]) => [...new Set(xs)].sort();
  const h = input.hints;
  return sha256Hex(
    JSON.stringify({
      v: 1,
      redactor: input.redactorVersion ?? REDACTOR_VERSION,
      ner: input.ner
        ? { name: input.ner.name, labels: list(input.ner.labels), failed: input.nerFailed }
        : null,
      strength: input.strength,
      keepProjectName: input.keepProjectName,
      hints: sha256Hex(
        JSON.stringify({
          usernames: list(h.usernames),
          homeDirs: list(h.homeDirs),
          hostnames: list(h.hostnames),
          fullNames: list(h.fullNames),
          emails: list(h.emails),
          gitOwners: list(h.gitOwners),
          githubUsername: h.githubUsername,
          projectRoot: h.projectRoot,
          // Order kept: it decides which root becomes /workspace/project-2, -3, … (R8).
          extraRoots: h.extraRoots ?? [],
          deny: list(h.deny),
          allow: list(h.allow),
        }),
      ),
    }),
  );
}

/** The trace had more text than NER scans (`ner_budget_exceeded`): part was checked by rules only. */
export function nerPartial(p: Pick<PreparedTrace, "report">): boolean {
  return p.report.riskFlags.some((f) => f.code === "ner_budget_exceeded");
}

/**
 * Publishing this trace needs name detection it didn't get: NER didn't load (missing, declined,
 * unavailable) or failed while redacting, and the user didn't turn it off on purpose; or the
 * trace had more text than NER scans and the user didn't accept that (`allowPartialNer`,
 * docs/plans/PRODUCTION_READINESS_PLAN.md §R20). Drafts are always allowed: they are reviewed on
 * traces.host before anyone else can see them.
 */
export function nerRequiredForPublish(
  p: Pick<PreparedTrace, "nerStatus" | "nerOptOut" | "report" | "allowPartialNer">,
): boolean {
  if (p.nerOptOut) return false;
  if (p.nerStatus !== "loaded") return true;
  if (p.report.riskFlags.some((f) => f.code === "ner_failed")) return true;
  return !p.allowPartialNer && nerPartial(p);
}

export interface NerLoadOptions {
  enabled: boolean;
  strength: Strength;
  modelsDir: string;
  /**
   * Asked once before downloading the strength's missing models (all of them or none). Omit to
   * never download (non-interactive runs): NER then runs only when every model is cached.
   */
  confirmDownload?: (missing: NerModelInfo[], totalBytes: number | null) => Promise<boolean>;
  /** Download progress across all the missing models. */
  onProgress?: (downloaded: number, total: number | null) => void;
  warn: (message: string) => void;
  /** Test hook. */
  importNer?: () => Promise<typeof import("@traces-host/redact-ner")>;
}

export interface NerModelStatus {
  model: NerModelInfo;
  /** Downloaded and verified in the models directory. */
  cached: boolean;
}

/**
 * Which of a strength's NER models are downloaded. `available` is false when local NER can't run
 * on this system at all (its optional dependencies are missing). Never downloads anything.
 */
export async function nerModelStatus(
  strength: Strength,
  modelsDir: string,
  importNer: () => Promise<typeof import("@traces-host/redact-ner")> = () =>
    import("@traces-host/redact-ner"),
): Promise<{ available: boolean; models: NerModelStatus[] }> {
  const info = strengthInfo(strength);
  let mod: typeof import("@traces-host/redact-ner");
  try {
    mod = await importNer();
  } catch (err) {
    debug("redact-ner import failed:", (err as Error).message);
    return { available: false, models: info.models.map((model) => ({ model, cached: false })) };
  }
  const models: NerModelStatus[] = [];
  for (const model of info.models) {
    let cached = false;
    try {
      cached = await mod.isNerModelCached(model.id, modelsDir);
    } catch {}
    models.push({ model, cached });
  }
  return { available: true, models };
}

export type NerStatus = "disabled" | "loaded" | "unavailable" | "not-downloaded" | "declined";

/** Said when NER can't run: nothing downstream catches what it would have found. */
const WITHOUT_NER =
  "names are then caught only by identity hints and your deny list (there is no server-side pass)";

/** "The low-strength NER model bert-base-NER (~110 MB) isn't downloaded", and the like. */
function notDownloaded(info: StrengthInfo, missing: NerModelInfo[]): string {
  const list = missing.map((m) => `${m.name} (~${m.approxMb} MB)`).join(" and ");
  const verb = missing.length === 1 ? "isn't" : "aren't";
  if (info.models.length === 1)
    return `The ${info.strength}-strength NER model ${list} ${verb} downloaded`;
  const strength = info.strength[0]!.toUpperCase() + info.strength.slice(1);
  return `${strength} strength needs all ${info.models.length} NER models, and ${list} ${verb} downloaded`;
}

/**
 * Loads the local NER backend for a redaction strength. Every model the strength uses must be
 * downloaded and load, or NER doesn't run at all. Any failure (missing optional deps,
 * unsupported platform, download error) produces a warning and `null`; redaction continues
 * without NER, the trace carries a `ner_not_run` risk flag and it can't be published (see
 * `nerRequiredForPublish`) unless the user turns NER off on purpose.
 */
export async function loadNer(
  opts: NerLoadOptions,
): Promise<{ backend: NerBackend | null; status: NerStatus }> {
  if (!opts.enabled) return { backend: null, status: "disabled" };
  const info = strengthInfo(opts.strength);
  let mod: typeof import("@traces-host/redact-ner");
  try {
    mod = await (opts.importNer ?? (() => import("@traces-host/redact-ner")))();
  } catch (err) {
    debug("redact-ner import failed:", (err as Error).message);
    opts.warn(`Local NER is unavailable on this system; continuing without it, so ${WITHOUT_NER}.`);
    return { backend: null, status: "unavailable" };
  }
  const missing: NerModelInfo[] = [];
  for (const m of info.models) {
    let cached = false;
    try {
      cached = await mod.isNerModelCached(m.id, opts.modelsDir);
    } catch {}
    if (!cached) missing.push(m);
  }
  const warnNotDownloaded = (models: NerModelInfo[]) =>
    opts.warn(
      `${notDownloaded(info, models)}, so ${WITHOUT_NER}, and the trace can only be uploaded as a draft. ` +
        `Run \`traces\` interactively or pass --download-ner to download ${models.length === 1 ? "it" : "them"}, ` +
        "or pass --no-ner to go without name detection.",
    );
  if (missing.length > 0 && !opts.confirmDownload) {
    warnNotDownloaded(missing);
    return { backend: null, status: "not-downloaded" };
  }

  // Bytes each missing model still needs (null when unknown), for one prompt and one progress bar.
  const missingBytes = new Map<NerModelKey, number | null>();
  for (const m of missing) {
    let bytes: number | null = null;
    try {
      bytes = await mod.nerModelMissingBytes(m.id, opts.modelsDir);
    } catch {}
    missingBytes.set(m.key, bytes);
  }
  const sizes = [...missingBytes.values()];
  const total = sizes.every((b) => b !== null) ? sizes.reduce<number>((n, b) => n + b!, 0) : null;
  if (missing.length > 0 && !(await opts.confirmDownload!(missing, total)))
    return { backend: null, status: "declined" };

  const backends: NerBackend[] = [];
  let base = 0;
  for (const m of info.models) {
    const agreed = missing.includes(m);
    // A model that was cached at the check is never downloaded without asking: if its files
    // went missing since, loading stops instead.
    let filesGone = false;
    try {
      const backend = await mod.loadNerBackend({
        model: m.id,
        cacheDir: opts.modelsDir,
        confirmDownload: async () => {
          filesGone = !agreed;
          return agreed;
        },
        onProgress: opts.onProgress ? (done) => opts.onProgress!(base + done, total) : undefined,
      });
      if (!backend) {
        if (filesGone) {
          warnNotDownloaded([m]);
          return { backend: null, status: "not-downloaded" };
        }
        opts.warn(
          `Local NER could not start on this platform; continuing without it, so ${WITHOUT_NER}.`,
        );
        return { backend: null, status: "unavailable" };
      }
      backends.push(backend);
    } catch (err) {
      opts.warn(
        `Local NER failed to load (${(err as Error).message}); continuing without it, so ${WITHOUT_NER}.`,
      );
      return { backend: null, status: "unavailable" };
    }
    base += missingBytes.get(m.key) ?? 0;
  }
  return { backend: combineNerBackends(backends), status: "loaded" };
}

/** One-line summary of redaction counts, e.g. "3 path, 1 secret". */
export function formatCounts(report: RedactionReport): string {
  const entries = Object.entries(report.counts).filter(([, n]) => (n ?? 0) > 0) as [
    string,
    number,
  ][];
  if (entries.length === 0) return "nothing redacted";
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
}
