import type { Trace } from "@traces-host/format";
import { parseSession, type SessionRef } from "@traces-host/parsers";
import {
  collectIdentityHints,
  type IdentityHints,
  type NerBackend,
  type RedactionReport,
  redactTrace,
} from "@traces-host/redact";
import { sha256Hex } from "../util/hash.js";
import { debug } from "../util/log.js";
import type { NerModelChoice, RedactConfig } from "./config.js";
import { DisplayRedactor } from "./display.js";
import { sessionKey } from "./sessions.js";
import { sourceKeyHash } from "./state.js";

export interface NerModelInfo {
  choice: NerModelChoice;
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
 * The local NER models. Redaction happens only on the user's machine, so the model chosen
 * here is the only name/PII model a trace ever passes through.
 */
export const NER_MODELS: Record<NerModelChoice, NerModelInfo> = {
  small: {
    choice: "small",
    id: "bert-base-ner",
    name: "bert-base-NER",
    approxMb: 110,
    detects: "person, organization and location names",
    resourceNote: null,
  },
  large: {
    choice: "large",
    id: "privacy-filter",
    name: "openai/privacy-filter",
    approxMb: 950,
    detects:
      "names, emails, phone numbers, addresses, account numbers, private URLs, dates and secrets",
    resourceNote: "It is slower than the small model and can use about 4 GB of memory.",
  },
};

export function nerModelInfo(choice: NerModelChoice): NerModelInfo {
  return NER_MODELS[choice];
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
  warnings: string[];
}

export type CollectHints = typeof collectIdentityHints;

/** Shared redaction inputs for one CLI run: config, identity hints (cached per project), NER. */
export class RedactionContext {
  #hints = new Map<string, Promise<IdentityHints>>();

  constructor(
    readonly config: RedactConfig,
    readonly githubUsername: string | null,
    readonly ner: NerBackend | null,
    private readonly collect: CollectHints = collectIdentityHints,
  ) {}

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
  const hints = await ctx.hints(parsed.projectRoot ?? ref.projectPath);
  const result = await redactTrace(input, {
    hints,
    keepProjectName: ctx.config.keep_project_name,
    ner: ctx.ner,
    mode: "client",
  });
  const json = JSON.stringify(result.trace);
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
    warnings: parsed.warnings,
  };
}

export interface NerLoadOptions {
  enabled: boolean;
  model: NerModelChoice;
  modelsDir: string;
  /**
   * Asked before downloading the model. Omit to never download (non-interactive runs): the
   * model is then used only when already cached.
   */
  confirmDownload?: (totalBytes: number | null) => Promise<boolean>;
  onProgress?: (downloaded: number, total: number | null) => void;
  warn: (message: string) => void;
  /** Test hook. */
  importNer?: () => Promise<typeof import("@traces-host/redact-ner")>;
}

export type NerStatus = "disabled" | "loaded" | "unavailable" | "not-downloaded" | "declined";

/** Said when NER can't run: nothing downstream catches what it would have found. */
const WITHOUT_NER =
  "names are then caught only by identity hints and your deny list (there is no server-side pass)";

/**
 * Loads the optional local NER backend. Any failure (missing optional deps, unsupported
 * platform, download error) produces a warning and `null`; redaction continues without NER and
 * the trace carries a `ner_disabled` risk flag.
 */
export async function loadNer(
  opts: NerLoadOptions,
): Promise<{ backend: NerBackend | null; status: NerStatus }> {
  if (!opts.enabled) return { backend: null, status: "disabled" };
  const info = nerModelInfo(opts.model);
  let mod: typeof import("@traces-host/redact-ner");
  try {
    mod = await (opts.importNer ?? (() => import("@traces-host/redact-ner")))();
  } catch (err) {
    debug("redact-ner import failed:", (err as Error).message);
    opts.warn(`Local NER is unavailable on this system; continuing without it, so ${WITHOUT_NER}.`);
    return { backend: null, status: "unavailable" };
  }
  let cached = false;
  try {
    cached = await mod.isNerModelCached(info.id, opts.modelsDir);
  } catch {}
  if (!cached && !opts.confirmDownload) {
    opts.warn(
      `The ${opts.model} NER model (${info.name}, ~${info.approxMb} MB) isn't downloaded, so ${WITHOUT_NER}. ` +
        "Run `traces` or `traces preview` interactively once to download it, or pass --no-ner to silence this.",
    );
    return { backend: null, status: "not-downloaded" };
  }
  let declined = false;
  try {
    const backend = await mod.loadNerBackend({
      model: info.id,
      cacheDir: opts.modelsDir,
      confirmDownload: async (_spec, total) => {
        const ok = opts.confirmDownload ? await opts.confirmDownload(total) : false;
        declined = !ok;
        return ok;
      },
      onProgress: opts.onProgress,
    });
    if (backend) return { backend, status: "loaded" };
    if (declined) return { backend: null, status: "declined" };
    opts.warn(
      `Local NER could not start on this platform; continuing without it, so ${WITHOUT_NER}.`,
    );
    return { backend: null, status: "unavailable" };
  } catch (err) {
    opts.warn(
      `Local NER failed to load (${(err as Error).message}); continuing without it, so ${WITHOUT_NER}.`,
    );
    return { backend: null, status: "unavailable" };
  }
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
