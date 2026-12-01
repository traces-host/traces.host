import { Me, ROUTES } from "@traces-host/api-contract";
import type { AgentId } from "@traces-host/format";
import { detectAgents } from "@traces-host/parsers";
import { CliError } from "../api/errors.js";
import { openUrl } from "../commands/auth.js";
import { claudeRetentionDays, retentionWarning } from "../commands/doctor.js";
import { fetchMe, login } from "../core/auth.js";
import {
  type CollectionChoice,
  listWritableCollections,
  resolveWritableCollection,
} from "../core/collections.js";
import type { Strength } from "../core/config.js";
import type { CliContext } from "../core/context.js";
import { loadNer, prepareTrace, RedactionContext, strengthInfo } from "../core/redaction.js";
import { discover, SummaryCache, sessionState } from "../core/sessions.js";
import type { LocalState } from "../core/state.js";
import { acceptTerms, needsTermsAcceptance, termsLinks } from "../core/terms.js";
import { uploadPrepared } from "../core/upload.js";
import type { NerReadiness, TuiDeps } from "./types.js";

export interface TuiOptions {
  agent?: AgentId | null;
  publish?: boolean;
  ner: boolean;
  /** --strength; overrides `strength` from redact.toml. */
  strength?: Strength;
  /** --collection (owner/name, URL or id); resolved before the picker opens. */
  collection?: string;
}

/** Wires the TUI to the real filesystem, parsers, redactor and API. */
export async function createTuiDeps(
  ctx: CliContext,
  opts: TuiOptions,
): Promise<TuiDeps & { warnings: string[]; flush(): Promise<void> }> {
  const config = await ctx.loadConfig();
  let state: LocalState = await ctx.state.read();
  const warnings: string[] = [];

  // Best-effort GitHub username refresh (a redaction hint) in the background; never blocks
  // the picker or offline use.
  let githubUsername = state.githubUsername;
  const mePromise: Promise<void> = (async () => {
    if (!(await ctx.auth.getToken().catch(() => null))) return;
    try {
      const me = await ctx.client.get(ROUTES.me, { schema: Me, timeoutMs: 5000 });
      githubUsername = me.username;
      if (state.githubUsername !== me.username) {
        state = await ctx.state.update((s) => {
          s.githubUsername = me.username;
        });
      }
    } catch {}
  })();

  let initialCollection: CollectionChoice | null = null;
  if (opts.collection) {
    if (!(await ctx.auth.getToken().catch(() => null)))
      throw new CliError("--collection needs a login: run `traces login` first.");
    initialCollection = await resolveWritableCollection(ctx.client, opts.collection);
  }

  const display = new RedactionContext(config, githubUsername, null);
  const cache = new SummaryCache(ctx.paths.summaryCache, await display.displayRedactor());
  let rctx: RedactionContext | null = null;

  let notice: string | null = null;
  const [claude] = await detectAgents({ agents: ["claude-code"] });
  if (claude?.found) {
    const home = ctx.env.HOME || (await import("node:os")).homedir();
    notice = retentionWarning(await claudeRetentionDays(ctx.env, home));
  }

  const nerEnabled = config.ner && opts.ner;
  const strength = opts.strength ?? config.strength;
  const nerStrength = strengthInfo(strength);
  // Naming the strength on the command line is an explicit ask, so it is offered even if declined before.
  const declined = () => state.nerDeclined.includes(strength) && opts.strength === undefined;
  let termsVersion: string | undefined;

  return {
    warnings,
    notice,
    nerStrength,
    initialAgent: opts.agent ?? null,
    initialPublish: opts.publish,
    initialCollection,
    listCollections: () => listWritableCollections(ctx.client),
    flush: () => cache.flush(),
    loadSessions: () => discover({}),
    summarize: (ref) => cache.summarize(ref),
    sessionState: (ref) => sessionState(ref, state),
    async nerReadiness(): Promise<NerReadiness> {
      if (!nerEnabled || declined()) return "off";
      try {
        const mod = await import("@traces-host/redact-ner");
        for (const m of nerStrength.models)
          if (!(await mod.isNerModelCached(m.id, ctx.paths.modelsDir))) return "needs-download";
        return "ready";
      } catch {
        return "off";
      }
    },
    async initRedaction(allowDownload, onProgress) {
      await mePromise;
      const { backend, status } = await loadNer({
        enabled: nerEnabled && (allowDownload || !declined()),
        strength,
        modelsDir: ctx.paths.modelsDir,
        warn: (m) => warnings.push(m),
        confirmDownload: async () => allowDownload,
        onProgress,
      });
      if (status === "declined" || (status === "loaded" && state.nerDeclined.includes(strength))) {
        state = await ctx.state.update((s) => {
          s.nerDeclined =
            status === "declined"
              ? [...new Set([...s.nerDeclined, strength])]
              : s.nerDeclined.filter((v) => v !== strength);
        });
      }
      rctx = new RedactionContext(config, githubUsername, backend);
    },
    async prepare(ref) {
      if (!rctx) rctx = new RedactionContext(config, githubUsername, null);
      return prepareTrace(ref, rctx);
    },
    isLoggedIn: async () => Boolean(await ctx.auth.getToken().catch(() => null)),
    async login(onPrompt) {
      await login({
        client: ctx.client,
        auth: ctx.auth,
        onPrompt: async (p) => {
          onPrompt(p);
          await openUrl(p.verificationUriComplete ?? p.verificationUri);
        },
      });
      try {
        const me = await fetchMe(ctx.client);
        githubUsername = me.username;
        state = await ctx.state.update((s) => {
          s.githubUsername = me.username;
        });
      } catch {}
    },
    disclaimerAccepted: async () => Boolean((await ctx.state.read()).disclaimerAcceptedAt),
    async acceptDisclaimer() {
      state = await ctx.state.update((s) => {
        s.disclaimerAcceptedAt = new Date().toISOString();
      });
    },
    async termsToAccept() {
      // A fresh GET /me (not the best-effort background one): errors surface instead of skipping.
      const me = await fetchMe(ctx.client);
      if (!needsTermsAcceptance(me)) return null;
      termsVersion = me.termsVersion;
      return termsLinks(ctx.client.origin);
    },
    async acceptTerms() {
      await acceptTerms(ctx.client, termsVersion);
    },
    upload: (p, publish, onProgress, collection) =>
      uploadPrepared(p, {
        client: ctx.client,
        state: ctx.state,
        publish,
        collectionId: collection?.id ?? null,
        onProgress,
      }),
  };
}
