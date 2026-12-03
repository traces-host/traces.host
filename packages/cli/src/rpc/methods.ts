import { randomUUID } from "node:crypto";
import type {
  AuthLoginResult,
  AuthStatusResult,
  ConsentStatusResult,
  InitializeResult,
  PrepareResult,
  RedactionDownloadResult,
  RedactionStatusResult,
  SessionInfo,
  UploadResult,
} from "@traces-host/cli-protocol";
import { PROTOCOL_VERSION, RPC_ERROR } from "@traces-host/cli-protocol";
import { LOCAL_AGENT_IDS } from "@traces-host/format";
import { REDACTOR_VERSION } from "@traces-host/redact";
import {
  DISCLAIMER_TEXT,
  describeResult,
  type NerStatus,
  nerPartial,
  nerRequiredForPublish,
  type PreparedTrace,
  type RedactionContext,
  type RedactionSettings,
  STRENGTHS,
  sameUploadContent,
  strengthInfo,
  type Traces,
} from "@traces-host/sdk";
import { z } from "zod";
import type { CallContext, Handler } from "./server.js";
import { ProtocolError } from "./server.js";

/** Prepared traces are dropped after this long without being uploaded or released. */
export const PREPARED_TTL_MS = 30 * 60_000;

const None = z.object({}).strict();
const Agent = z.enum(LOCAL_AGENT_IDS);
const Redaction = z
  .object({ strength: z.enum(STRENGTHS).optional(), ner: z.boolean().optional() })
  .strict();
const Initialize = z.object({
  protocolVersion: z.number().int(),
  client: z.object({ name: z.string().max(100), version: z.string().max(100) }),
});
const Resolve = z
  .object({ session: z.string().min(1).max(4096), agent: Agent.optional() })
  .strict();
const Prepare = Redaction.extend({
  session: z.string().min(1).max(4096),
  agent: Agent.optional(),
  title: z.string().max(300).optional(),
  allowPartialNer: z.boolean().optional(),
}).strict();
const ConsentStatus = z.object({ publish: z.boolean() }).strict();
const AcceptTerms = z.object({ version: z.string().min(1).max(40).nullable() }).strict();
const Upload = z
  .object({
    prepareId: z.string().min(1).max(100),
    publish: z.boolean(),
    collection: z.string().min(1).max(500).optional(),
  })
  .strict();
const PrepareRef = z.object({ prepareId: z.string().min(1).max(100) }).strict();

interface LoadedRedaction {
  context: RedactionContext;
  ner: NerStatus;
  warnings: string[];
}

export interface RpcMethodsOptions {
  traces: Traces;
  cliVersion: string;
  now?: () => number;
}

/**
 * The `traces rpc` methods (see @traces-host/cli-protocol). One instance per connection: it
 * holds the redacted traces between `prepare` and `upload`, and the loaded NER models.
 */
export function createRpcMethods(opts: RpcMethodsOptions): {
  handlers: Record<string, Handler>;
  close(): void;
} {
  const { traces } = opts;
  const now = opts.now ?? Date.now;
  const prepared = new Map<string, { trace: PreparedTrace; timer: NodeJS.Timeout }>();
  const redaction = new Map<string, Promise<LoadedRedaction>>();
  let identityRefreshed = false;

  const release = (id: string) => {
    const entry = prepared.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    prepared.delete(id);
  };

  const keyOf = (s: RedactionSettings) => `${s.strength}:${s.nerEnabled}`;

  /** The redaction inputs for these settings, loaded once per connection (NER is slow to load). */
  const loadRedaction = async (
    settings: RedactionSettings,
    download: boolean,
    onProgress?: (done: number, total: number | null) => void,
  ): Promise<LoadedRedaction> => {
    const key = keyOf(settings);
    const cached = redaction.get(key);
    if (cached && !download) return cached;
    if (cached && download) {
      const c = await cached.catch(() => null);
      if (c?.ner === "loaded") return c;
    }
    // The GitHub username is a redaction hint; refresh it once when signed in (best effort).
    if (!identityRefreshed && (await traces.isLoggedIn())) {
      identityRefreshed = true;
      await traces.me().catch(() => {});
    }
    const warnings: string[] = [];
    const p = traces
      .redactionContext(settings, { download, onProgress, warn: (m) => warnings.push(m) })
      .then(({ context, ner }) => ({ context, ner, warnings }));
    redaction.set(key, p);
    p.catch(() => redaction.delete(key));
    return p;
  };

  const handlers: Record<string, Handler> = {
    async initialize(params): Promise<InitializeResult> {
      const p = Initialize.parse(params);
      if (p.protocolVersion !== PROTOCOL_VERSION)
        throw new ProtocolError(
          `This traces CLI speaks protocol ${PROTOCOL_VERSION}, not ${p.protocolVersion}. ` +
            (p.protocolVersion > PROTOCOL_VERSION
              ? "Update it with `npm install -g @traces-host/cli@latest`."
              : `Update ${p.client.name}.`),
          RPC_ERROR.failed,
        );
      return {
        protocolVersion: PROTOCOL_VERSION,
        cliVersion: opts.cliVersion,
        redactorVersion: REDACTOR_VERSION,
        apiOrigin: traces.context.client.origin,
      };
    },

    async "auth.status"(params): Promise<AuthStatusResult> {
      None.parse(params);
      const status = await traces.authStatus();
      let username: string | null = null;
      if (status.loggedIn) username = (await traces.me().catch(() => null))?.username ?? null;
      return { loggedIn: status.loggedIn, kind: status.kind, username };
    },

    async "auth.login"(params, call): Promise<AuthLoginResult> {
      None.parse(params);
      await traces.login((p) => {
        call.notify("auth.prompt", {
          id: call.id,
          userCode: p.userCode,
          url: p.verificationUriComplete ?? p.verificationUri,
          expiresAt: new Date(now() + p.expiresInSec * 1000).toISOString(),
        });
      }, call.signal);
      const me = await traces.me();
      identityRefreshed = true;
      return { username: me.username };
    },

    async "sessions.resolve"(params): Promise<SessionInfo> {
      const p = Resolve.parse(params);
      const ref = await traces.resolveSession(p.session, { agent: p.agent });
      const summary = await traces.summarize(ref);
      return {
        agent: ref.agent,
        sessionId: ref.sessionId,
        title: summary.title,
        project: summary.project,
        messageCount: summary.messageCount,
        updatedAt: summary.updatedAt,
        state: await traces.sessionState(ref),
      };
    },

    async "redaction.status"(params): Promise<RedactionStatusResult> {
      const settings = await traces.redactionSettings(Redaction.parse(params));
      const status = await traces.nerStatus(settings.strength);
      return {
        strength: settings.strength,
        nerEnabled: settings.nerEnabled,
        declined: settings.declined,
        available: status.available,
        detects: strengthInfo(settings.strength).detects,
        models: status.models.map((m) => ({
          name: m.model.name,
          approxMb: m.model.approxMb,
          cached: m.cached,
          note: m.model.resourceNote,
        })),
      };
    },

    async "redaction.download"(params, call): Promise<RedactionDownloadResult> {
      const p = Redaction.parse(params);
      // Asking to download is an explicit request, even for a strength declined before.
      const settings = { ...(await traces.redactionSettings(p)), declined: false };
      const loaded = await loadRedaction(settings, true, (done, total) =>
        call.notify("$/progress", { id: call.id, phase: "download", done, total }),
      );
      return { ner: loaded.ner, warnings: loaded.warnings };
    },

    async prepare(params, call): Promise<PrepareResult> {
      const p = Prepare.parse(params);
      const settings = await traces.redactionSettings({ ner: p.ner, strength: p.strength });
      call.notify("$/progress", { id: call.id, phase: "parse" });
      const ref = await traces.resolveSession(p.session, { agent: p.agent });
      const loaded = await loadRedaction(settings, false);
      if (call.signal.aborted) throw new DOMException("Cancelled", "AbortError");
      call.notify("$/progress", { id: call.id, phase: "redact" });
      const trace = await traces.prepare(ref, loaded.context, { title: p.title });
      // Accepting partial name detection is per request, not part of the cached context.
      trace.allowPartialNer = p.allowPartialNer === true;
      const previous = await traces.lastUpload(trace.keyHash);
      const prepareId = randomUUID();
      const timer = setTimeout(() => release(prepareId), PREPARED_TTL_MS);
      timer.unref?.();
      prepared.set(prepareId, { trace, timer });
      return {
        prepareId,
        sessionKey: trace.sessionKey,
        title: trace.trace.title,
        messageCount: trace.trace.stats.messages,
        counts: Object.fromEntries(
          Object.entries(trace.report.counts).filter(([, n]) => (n ?? 0) > 0),
        ) as Record<string, number>,
        riskFlags: trace.report.riskFlags.map((f) => ({
          code: f.code,
          severity: f.severity,
          message: f.message,
        })),
        blocked: trace.blocked,
        findings: trace.report.verification.findings.slice(0, 20).map((f) => ({
          category: f.category,
          rule: f.rule,
          field: f.field,
          preview: f.preview,
        })),
        ner: {
          status: loaded.ner,
          backend: trace.report.ner.backend,
          optOut: trace.nerOptOut,
          partial: nerPartial(trace),
        },
        nerRequiredForPublish: nerRequiredForPublish(trace),
        warnings: [...loaded.warnings, ...trace.warnings.slice(0, 5)],
        previous: previous
          ? {
              traceId: previous.traceId,
              published: Boolean(previous.published),
              uploadedAt: previous.uploadedAt,
              sameContent: sameUploadContent(previous, trace),
            }
          : null,
      };
    },

    async "consent.status"(params): Promise<ConsentStatusResult> {
      const p = ConsentStatus.parse(params);
      const terms = p.publish ? await traces.termsToAccept() : null;
      return {
        disclaimerAccepted: await traces.disclaimerAccepted(),
        disclaimerText: DISCLAIMER_TEXT,
        terms: terms ? { version: terms.version ?? null, links: terms.links } : null,
      };
    },

    async "consent.acceptDisclaimer"(params) {
      None.parse(params);
      await traces.acceptDisclaimer();
      return {};
    },

    async "consent.acceptTerms"(params) {
      const p = AcceptTerms.parse(params);
      await traces.acceptTerms(p.version ?? undefined);
      return {};
    },

    async upload(params, call: CallContext): Promise<UploadResult> {
      const p = Upload.parse(params);
      const entry = prepared.get(p.prepareId);
      if (!entry)
        throw new ProtocolError(
          "Unknown prepareId: prepare the session again (prepared traces expire after 30 minutes).",
          RPC_ERROR.failed,
        );
      const collection = p.collection ? await traces.resolveWritableCollection(p.collection) : null;
      const r = await traces.upload(entry.trace, {
        publish: p.publish,
        collectionId: collection?.id ?? null,
        signal: call.signal,
        onProgress: (pr) => call.notify("$/progress", { id: call.id, ...pr }),
      });
      return {
        traceId: r.traceId,
        status: r.status,
        url: r.url,
        isUpdate: r.isUpdate,
        timedOut: r.timedOut,
        lastError: r.lastError,
        collection: collection && !r.collectionIgnored ? collection.ref : null,
        summary: describeResult(r, collection?.ref),
      };
    },

    async release(params) {
      release(PrepareRef.parse(params).prepareId);
      return {};
    },

    async shutdown(params) {
      None.parse(params);
      return {};
    },
  };

  return {
    handlers,
    close() {
      for (const id of [...prepared.keys()]) release(id);
    },
  };
}
