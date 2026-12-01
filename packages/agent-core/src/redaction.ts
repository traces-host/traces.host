/**
 * Local redaction for Traces Code uploads: the traces CLI's engine and settings
 * (packages/cli/src/core/redaction.ts) plus a per-text NER result cache, so each turn only runs
 * the model on text it hasn't seen.
 */
import { stat } from "node:fs/promises";
import type { Trace } from "@traces-host/format";
import {
  collectIdentityHints,
  type IdentityHints,
  type NerBackend,
  type NerEntity,
  type RedactionReport,
  redactTrace,
} from "@traces-host/redact";
import type { NerRuntime } from "@traces-host/redact-ner";
import { loadRedactConfig, type NerModelChoice, type RedactConfig } from "./config.js";
import type { AgentLogger } from "./types.js";
import { errorMessage, sha256Hex, yieldToEventLoop } from "./util.js";

export interface NerModelInfo {
  choice: NerModelChoice;
  /** Model id in @traces-host/redact-ner. */
  id: "bert-base-ner" | "privacy-filter";
  /** Display name shown when asking to download. */
  name: string;
  /** Approximate size, used when the exact size is unknown. */
  approxMb: number;
}

/** Same models as the traces CLI's NER_MODELS. */
export const NER_MODELS: Record<NerModelChoice, NerModelInfo> = {
  small: { choice: "small", id: "bert-base-ner", name: "bert-base-NER", approxMb: 110 },
  large: { choice: "large", id: "privacy-filter", name: "openai/privacy-filter", approxMb: 950 },
};

/** Default bound of the NER cache: about 32 MB of input text. */
export const NER_CACHE_BYTES = 32 * 1024 * 1024;

/**
 * Wraps a NER backend with an LRU of results keyed by sha256(text). Entity offsets are relative
 * to the text, so a cached result is valid wherever the same text appears again.
 */
export class CachedNerBackend implements NerBackend {
  readonly name: string;
  readonly labels: NerBackend["labels"];
  #cache = new Map<string, { entities: NerEntity[]; size: number }>();
  #size = 0;
  hits = 0;
  misses = 0;

  constructor(
    readonly inner: NerBackend,
    readonly maxBytes = NER_CACHE_BYTES,
  ) {
    this.name = inner.name;
    this.labels = inner.labels;
  }

  /** Approximate bytes of input text currently cached. */
  get size(): number {
    return this.#size;
  }

  get entries(): number {
    return this.#cache.size;
  }

  async detect(texts: string[]): Promise<NerEntity[][]> {
    const keys = texts.map((t) => sha256Hex(t));
    const results: (NerEntity[] | undefined)[] = new Array(texts.length);
    const missing = new Map<string, number[]>();
    keys.forEach((key, i) => {
      const hit = this.#cache.get(key);
      if (hit) {
        // Refresh recency.
        this.#cache.delete(key);
        this.#cache.set(key, hit);
        results[i] = hit.entities;
        this.hits++;
        return;
      }
      const list = missing.get(key);
      if (list) list.push(i);
      else missing.set(key, [i]);
    });
    if (missing.size) {
      const order = [...missing.values()].map((idx) => idx[0]!);
      this.misses += order.length;
      const detected = await this.inner.detect(order.map((i) => texts[i]!));
      order.forEach((first, j) => {
        const entities = detected[j] ?? [];
        for (const i of missing.get(keys[first]!)!) results[i] = entities;
        this.#store(keys[first]!, entities, texts[first]!.length);
      });
    }
    return results.map((r) => (r ?? []).map((e) => ({ ...e })));
  }

  #store(key: string, entities: NerEntity[], size: number): void {
    if (size > this.maxBytes) return;
    this.#cache.set(key, { entities: entities.map((e) => ({ ...e })), size });
    this.#size += size;
    for (const [k, v] of this.#cache) {
      if (this.#size <= this.maxBytes) break;
      this.#cache.delete(k);
      this.#size -= v.size;
    }
  }
}

/** sha256 of the unredacted canonical JSON: the stable "did the session change?" signal. */
export function sourceHash(trace: Trace): string {
  return sha256Hex(JSON.stringify(trace));
}

export interface RedactedTrace {
  /** Redacted canonical trace (what gets uploaded). */
  trace: Trace;
  report: RedactionReport;
  /** Verification failed: must not be uploaded. */
  blocked: boolean;
  /** Canonical JSON of `trace` (the exact upload body before gzip). */
  json: string;
  /** sha256 of `json`. */
  contentSha256: string;
  /** sha256 of the unredacted canonical JSON (local change detection only). */
  sourceSha256: string;
}

type NerModule = Pick<
  typeof import("@traces-host/redact-ner"),
  "isNerModelCached" | "loadNerBackend"
>;

export interface RedactorOptions {
  redactConfigPath: string;
  modelCacheDir: string;
  /** Asked once before a model download; absent → never download. */
  confirmModelDownload?(info: { model: string; bytes: number }): Promise<boolean>;
  /** Download refusals are remembered (in the sync state file) so we don't ask every turn. */
  isNerDeclined(choice: NerModelChoice): boolean;
  recordNerDeclined(choice: NerModelChoice): void;
  /** traces.host username (identity hint), when known. */
  githubUsername(): string | null;
  logger: AgentLogger;
  nerRuntime?: NerRuntime;
  /** onnxruntime-web WASM directory (compiled binaries pass their extracted copy). */
  wasmPaths?: string;
  nerCacheBytes?: number;
  /** Test hooks. */
  importNer?: () => Promise<NerModule>;
  collectHints?: typeof collectIdentityHints;
}

export class Redactor {
  #config: { key: string; value: RedactConfig } | null = null;
  #hints = new Map<string, Promise<IdentityHints>>();
  /** Loaded backends (or null after a hard failure) per model, for this process. */
  #ner = new Map<NerModelChoice, Promise<CachedNerBackend | null>>();
  /** Models whose runtime or download failed in this process (not retried until restart). */
  #hardFailure = new Set<NerModelChoice>();
  #warned = new Set<string>();

  constructor(private readonly opts: RedactorOptions) {}

  /** Loads redact.toml, re-reading it only when its mtime or size changes. */
  async config(): Promise<RedactConfig> {
    const path = this.opts.redactConfigPath;
    let key = "missing";
    try {
      const st = await stat(path);
      key = `${st.mtimeMs}:${st.size}`;
    } catch {}
    if (this.#config?.key === key) return this.#config.value;
    const value = await loadRedactConfig(path);
    this.#config = { key, value };
    return value;
  }

  /** Identity hints, cached per project root (and per deny/allow list and username). */
  hints(projectRoot: string | null, config: RedactConfig): Promise<IdentityHints> {
    const githubUsername = this.opts.githubUsername();
    const key = JSON.stringify([projectRoot ?? "", githubUsername, config.deny, config.allow]);
    let p = this.#hints.get(key);
    if (!p) {
      p = (this.opts.collectHints ?? collectIdentityHints)({
        projectRoot,
        githubUsername,
        deny: config.deny,
        allow: config.allow,
      });
      p.catch(() => this.#hints.delete(key));
      this.#hints.set(key, p);
    }
    return p;
  }

  #warnOnce(key: string, message: string, data?: Record<string, unknown>): void {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.opts.logger.warn(message, data);
  }

  /** The NER backend for this config, or null (uploads then carry the `ner_disabled` flag). */
  async ner(config: RedactConfig): Promise<CachedNerBackend | null> {
    if (!config.ner) return null;
    const choice = config.ner_model;
    const memo = this.#ner.get(choice);
    if (memo) return memo;
    const p = this.#loadNer(choice);
    this.#ner.set(choice, p);
    const backend = await p;
    // Only a loaded backend or a hard failure is remembered; "not downloaded" / "declined" are
    // re-checked next time (the CLI may download the model meanwhile).
    if (!backend && !this.#hardFailure.has(choice)) this.#ner.delete(choice);
    return backend;
  }

  async #loadNer(choice: NerModelChoice): Promise<CachedNerBackend | null> {
    const info = NER_MODELS[choice];
    const fail = (message: string) => {
      this.#hardFailure.add(choice);
      this.#warnOnce(`ner-fail:${choice}`, message);
      return null;
    };
    let mod: NerModule;
    try {
      mod = await (this.opts.importNer ?? (() => import("@traces-host/redact-ner")))();
    } catch (err) {
      return fail(`Local NER is unavailable (${errorMessage(err)}); syncing without it.`);
    }
    let cached = false;
    try {
      cached = await mod.isNerModelCached(info.id, this.opts.modelCacheDir);
    } catch {}
    if (!cached) {
      if (!this.opts.confirmModelDownload) {
        this.#warnOnce(
          `ner-missing:${choice}`,
          `The ${choice} NER model (${info.name}) isn't downloaded; syncing without NER.`,
        );
        return null;
      }
      if (this.opts.isNerDeclined(choice)) return null;
    }
    let declined = false;
    try {
      const backend = await mod.loadNerBackend({
        model: info.id,
        cacheDir: this.opts.modelCacheDir,
        runtime: this.opts.nerRuntime ?? "auto",
        ...(this.opts.wasmPaths ? { wasmPaths: this.opts.wasmPaths } : {}),
        confirmDownload: async (_spec, total) => {
          const ask = this.opts.confirmModelDownload;
          const ok = ask
            ? await ask({ model: info.name, bytes: total ?? info.approxMb * 1_000_000 })
            : false;
          if (!ok) {
            declined = true;
            this.opts.recordNerDeclined(choice);
          }
          return ok;
        },
      });
      if (backend) {
        this.opts.logger.info("NER model loaded", { model: backend.name });
        return new CachedNerBackend(backend, this.opts.nerCacheBytes);
      }
      if (declined) return null;
      return fail("Local NER could not start on this platform; syncing without it.");
    } catch (err) {
      return fail(`Local NER failed to load (${errorMessage(err)}); syncing without it.`);
    }
  }

  /** Full client-side redaction of an unredacted trace → upload body + hashes. */
  async redact(trace: Trace, projectRoot: string | null): Promise<RedactedTrace> {
    const config = await this.config();
    const sourceSha256 = sourceHash(trace);
    const hints = await this.hints(projectRoot, config);
    const ner = await this.ner(config);
    await yieldToEventLoop();
    const result = await redactTrace(trace, {
      hints,
      keepProjectName: config.keep_project_name,
      ner,
      mode: "client",
    });
    await yieldToEventLoop();
    const json = JSON.stringify(result.trace);
    return {
      trace: result.trace,
      report: result.report,
      blocked: result.blocked,
      json,
      contentSha256: sha256Hex(json),
      sourceSha256,
    };
  }
}
