import type { Me } from "@traces-host/api-contract";
import type { AgentId } from "@traces-host/format";
import type { DiscoverOptions, SessionRef } from "@traces-host/parsers";
import { ConsentRequiredError } from "./api/errors.js";
import type { DevicePrompt } from "./api/oauth.js";
import { fetchMe, type LoginResult, login, rememberUsername } from "./core/auth.js";
import {
  type CollectionChoice,
  listWritableCollections,
  resolveWritableCollection,
} from "./core/collections.js";
import type { RedactConfig, Strength } from "./core/config.js";
import {
  acceptDisclaimer,
  disclaimerAccepted,
  type TermsToAccept,
  termsToAccept,
} from "./core/consent.js";
import { type ContextOptions, createContext, type TracesContext } from "./core/context.js";
import {
  loadNer,
  type NerStatus,
  nerModelStatus,
  type PreparedTrace,
  type PrepareOptions,
  prepareTrace,
  RedactionContext,
} from "./core/redaction.js";
import {
  type DisplaySummary,
  discover,
  resolveSession,
  type SessionState,
  SummaryCache,
  sessionState,
} from "./core/sessions.js";
import type { UploadRecord } from "./core/state.js";
import { acceptTerms } from "./core/terms.js";
import {
  type UploadProgress,
  type UploadResult,
  unchangedUpload,
  uploadPrepared,
} from "./core/upload.js";

export interface TracesOptions extends ContextOptions {
  /** Where to look for local sessions (defaults: the real home directory and environment). */
  discovery?: Omit<DiscoverOptions, "agents">;
}

/** The redaction settings for one run: redact.toml with the caller's overrides applied. */
export interface RedactionSettings {
  config: RedactConfig;
  strength: Strength;
  /**
   * NER wanted by both redact.toml (`ner`) and the caller (`ner: false` is `--no-ner`). When
   * false, the user opted out on purpose and traces redacted without NER may be published.
   */
  nerEnabled: boolean;
  /**
   * The user declined this strength's model download before. It isn't offered again unless the
   * caller names the strength explicitly.
   */
  declined: boolean;
}

export interface UploadOptions {
  publish: boolean;
  /** Add the processed trace to this collection (you must own or contribute to it). */
  collectionId?: string | null;
  onProgress?: (p: UploadProgress) => void;
  signal?: AbortSignal;
}

/**
 * The traces CLI's functionality without a terminal: sign-in, local sessions, local redaction
 * (with NER), consent and uploads. Nothing here prompts or prints; every consent is an explicit
 * call the integration makes after asking its user.
 */
export class Traces {
  #summaries: Promise<SummaryCache> | null = null;

  constructor(
    readonly context: TracesContext,
    private readonly discovery: Omit<DiscoverOptions, "agents"> = {},
  ) {}

  // ------------------------------------------------------------------ account

  authStatus() {
    return this.context.auth.status();
  }

  async isLoggedIn(): Promise<boolean> {
    return Boolean(await this.context.auth.getToken().catch(() => null));
  }

  /** GET /me. Also remembers the username, a redaction hint for later offline runs. */
  async me(): Promise<Me> {
    const me = await fetchMe(this.context.client);
    await rememberUsername(this.context.state, me.username);
    return me;
  }

  /** Signs in with the device flow; `onPrompt` shows the user the code and the link. */
  login(
    onPrompt: (p: DevicePrompt) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<LoginResult> {
    return login({ client: this.context.client, auth: this.context.auth, onPrompt, signal });
  }

  logout() {
    return this.context.auth.logout();
  }

  // ------------------------------------------------------------------ sessions

  discover(opts: { agent?: AgentId | AgentId[] } = {}): Promise<SessionRef[]> {
    return discover({ ...this.discovery, agent: opts.agent });
  }

  /** `agent:id`, an id, a unique id prefix (4+ characters) or a session file path. */
  async resolveSession(input: string, opts: { agent?: AgentId } = {}): Promise<SessionRef> {
    return resolveSession(input, await this.discover({ agent: opts.agent }));
  }

  /** Display-redacted title, project and counts (cached in the summary cache). */
  async summarize(ref: SessionRef): Promise<DisplaySummary> {
    this.#summaries ??= (async () => {
      const config = await this.context.loadConfig();
      const state = await this.context.state.read();
      const display = new RedactionContext(config, state.githubUsername, null);
      return new SummaryCache(this.context.paths.summaryCache, await display.displayRedactor());
    })();
    const cache = await this.#summaries;
    const summary = await cache.summarize(ref);
    await cache.flush();
    return summary;
  }

  async sessionState(ref: SessionRef): Promise<SessionState> {
    return sessionState(ref, await this.context.state.read());
  }

  /** The last upload of this session from this machine, if any. */
  async lastUpload(keyHash: string): Promise<UploadRecord | null> {
    return (await this.context.state.read()).uploads[keyHash] ?? null;
  }

  // ------------------------------------------------------------------ redaction

  async redactionSettings(
    overrides: { ner?: boolean; strength?: Strength } = {},
  ): Promise<RedactionSettings> {
    const config = await this.context.loadConfig();
    const state = await this.context.state.read();
    const strength = overrides.strength ?? config.strength;
    return {
      config,
      strength,
      nerEnabled: config.ner && overrides.ner !== false,
      declined: state.nerDeclined.includes(strength) && overrides.strength === undefined,
    };
  }

  /** Which NER models the strength needs and which are downloaded. Never downloads. */
  nerStatus(strength: Strength) {
    return nerModelStatus(strength, this.context.paths.modelsDir);
  }

  /**
   * Loads the redaction inputs for a run: identity hints and, when enabled, the local NER models.
   * Missing models are downloaded only with `download: true` (after asking the user); otherwise
   * NER runs only when every model is already there. Warnings explain any run without NER.
   */
  async redactionContext(
    settings: RedactionSettings,
    opts: {
      download?: boolean;
      onProgress?: (done: number, total: number | null) => void;
      warn?: (message: string) => void;
    } = {},
  ): Promise<{ context: RedactionContext; ner: NerStatus }> {
    const state = await this.context.state.read();
    const warn = opts.warn ?? (() => {});
    // A declined download isn't offered again (models already downloaded still load), but it is
    // not an opt-out: the run reports "declined" so publishing is refused. Only `ner: false` or
    // redact.toml `ner = false` opts out.
    const declined = settings.nerEnabled && settings.declined && !opts.download;
    const held: string[] = [];
    const loaded = await loadNer({
      enabled: settings.nerEnabled,
      strength: settings.strength,
      modelsDir: this.context.paths.modelsDir,
      warn: declined ? (m) => held.push(m) : warn,
      confirmDownload: opts.download ? async () => true : undefined,
      onProgress: opts.onProgress,
    });
    const { backend } = loaded;
    const status: NerStatus =
      declined && loaded.status === "not-downloaded" ? "declined" : loaded.status;
    if (status === "declined")
      warn(
        `You declined downloading the ${settings.strength}-strength name detector, so names are caught only by ` +
          "identity hints and your deny list, and the trace can only be uploaded as a draft. " +
          "Download it to publish, or turn name detection off on purpose.",
      );
    else for (const m of held) warn(m);
    if (status === "loaded" && state.nerDeclined.includes(settings.strength)) {
      await this.context.state.update((s) => {
        s.nerDeclined = s.nerDeclined.filter((v) => v !== settings.strength);
      });
    }
    return {
      context: new RedactionContext(settings.config, state.githubUsername, backend, {
        nerStatus: status,
        nerOptOut: !settings.nerEnabled,
        strength: settings.strength,
      }),
      ner: status,
    };
  }

  /** Parses and redacts a session locally. The result holds the exact bytes an upload sends. */
  prepare(ref: SessionRef, rctx: RedactionContext, opts: PrepareOptions = {}) {
    return prepareTrace(ref, rctx, opts);
  }

  // ------------------------------------------------------------------ consent

  disclaimerAccepted(): Promise<boolean> {
    return disclaimerAccepted(this.context.state);
  }

  /** Call only after the user accepted the disclaimer text (DISCLAIMER_TEXT). */
  acceptDisclaimer(): Promise<void> {
    return acceptDisclaimer(this.context.state);
  }

  /** The Terms to accept before publishing (fresh GET /me), or null when nothing is needed. */
  async termsToAccept(): Promise<TermsToAccept | null> {
    return termsToAccept(await this.me(), this.context.client.origin);
  }

  /** Call only after the user accepted the Terms version from `termsToAccept`. */
  async acceptTerms(version: string | undefined): Promise<void> {
    await acceptTerms(this.context.client, version);
  }

  // ------------------------------------------------------------------ uploads

  /** The earlier upload this one would only repeat (see `unchangedUpload`), or null. */
  async unchangedUpload(
    p: PreparedTrace,
    opts: { publish: boolean; force?: boolean },
  ): Promise<UploadRecord | null> {
    return unchangedUpload(p, await this.context.state.read(), opts);
  }

  /**
   * Uploads a prepared trace (a private draft unless `publish`). Refuses until the disclaimer was
   * accepted. Publishing also needs the current Terms; the server refuses it otherwise.
   */
  async upload(p: PreparedTrace, opts: UploadOptions): Promise<UploadResult> {
    if (!(await this.disclaimerAccepted())) throw new ConsentRequiredError("disclaimer");
    return uploadPrepared(p, {
      client: this.context.client,
      state: this.context.state,
      publish: opts.publish,
      collectionId: opts.collectionId ?? null,
      onProgress: opts.onProgress,
      signal: opts.signal,
    });
  }

  resolveWritableCollection(input: string): Promise<CollectionChoice> {
    return resolveWritableCollection(this.context.client, input);
  }

  listWritableCollections(): Promise<CollectionChoice[]> {
    return listWritableCollections(this.context.client);
  }
}

export function createTraces(opts: TracesOptions): Traces {
  return new Traces(createContext(opts), opts.discovery);
}
