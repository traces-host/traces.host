export * as TracesPlugin from "./plugin.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Duration, Effect, Scope } from "effect"
import { Bus } from "../../bus.js"
import { Session } from "../../session.js"
import { SessionTransfer } from "../../session/transfer.js"
import type { PluginInternal } from "../internal.js"
import { ProviderRefresh } from "../provider/refresh.js"
import { TracesCommand } from "./command.js"
import { TracesCore } from "./core.js"
import { TracesIntegration } from "./integration.js"
import { TracesProvider } from "./provider.js"
import { TracesSigning } from "./signing.js"
import { TracesStatus } from "./status.js"
import { TracesSync } from "./sync.js"

const catalogInterval = Duration.minutes(10)
const truthy = (value: string | undefined) => ["1", "true"].includes(value?.toLowerCase() ?? "")

/**
 * Traces Code's only provider and its session sync. Built in and guarded, so repository config can't remove it.
 * The business logic lives in the vendored `@traces-host/agent-core`; this plugin connects it to OpenCode.
 */
export const Plugin = define<Bus.Service | Global.Service | Session.Service | SessionTransfer.Service | Scope.Scope>({
  id: "traces.provider.traces",
  effect: Effect.fn(function* (ctx) {
    const global = yield* Global.Service
    const scope = yield* Scope.Scope
    const context = yield* Effect.context<Session.Service | SessionTransfer.Service>()
    const run = Effect.runPromiseWith(context)
    const runFork = Effect.runForkWith(context)
    const version = TracesCore.clientVersion(ctx.app.version)
    // The host is lent to the core before `status` below exists; anything reported that early is only logged.
    const report: { current?: TracesStatus.Reporter } = {}
    const asked = { ner: false }

    const consent = (info: { readonly model: string; readonly bytes: number }) =>
      Effect.gen(function* () {
        if (truthy(process.env.TRACES_CODE_NER_DOWNLOAD)) return true
        const stored = yield* ctx.storage.get(TracesCommand.nerStorageKey)
        if (stored === true) return true
        if (stored === undefined && !asked.ner && report.current) {
          asked.ner = true
          yield* report.current.toast(ctx.location, {
            message: `Uploads are redacted without the ${info.model} NER model (${Math.ceil(info.bytes / 1_000_000)} MB, not downloaded). Run "/traces ner on" to allow the download.`,
            variant: "info",
            duration: 20_000,
          })
        }
        return false
      })

    const acquired = yield* TracesCore.acquire({
      stateDir: global.state,
      version: ctx.app.version,
      host: {
        getApiKey: () => run(TracesIntegration.apiKey(ctx)),
        loadSession: (sessionID) => run(TracesSync.load(Session.ID.make(sessionID), version)),
        onUnauthorized: () => void runFork(TracesIntegration.rejected(ctx)),
        // Never download silently: only an explicit opt-in allows it, and asking happens through a toast.
        confirmModelDownload: (info) => run(consent(info)),
        onStatus: (event) =>
          void runFork(report.current?.sync(event) ?? Effect.logDebug("traces.host sync status", event)),
        logger: {
          debug: (message, data) => void runFork(Effect.logDebug(message, data ?? {})),
          info: (message, data) => void runFork(Effect.logInfo(message, data ?? {})),
          warn: (message, data) => void runFork(Effect.logWarning(message, data ?? {})),
          error: (message, data) => void runFork(Effect.logError(message, data ?? {})),
        },
      },
    }).pipe(
      Effect.map((core) => ({ core })),
      Effect.catch((cause) => Effect.logError("traces.host is unavailable", { cause }).pipe(Effect.as(undefined))),
    )
    if (!acquired) return
    const core = acquired.core

    const status = yield* TracesStatus.make(ctx, core)
    report.current = status
    const signedIn = TracesIntegration.apiKey(ctx).pipe(
      Effect.map((key) => key !== null),
      Effect.orElseSucceed(() => false),
    )

    yield* TracesIntegration.register(ctx, core)
    const provider = yield* TracesProvider.register(ctx, {
      core,
      signedIn,
      onEnabledChange: (enabled) =>
        status.toast(ctx.location, {
          message: enabled
            ? "traces.host inference is available again."
            : "traces.host inference is switched off for now. Your sessions still sync.",
          variant: enabled ? "success" : "warning",
        }),
    })
    yield* TracesSigning.register(ctx, core)
    yield* TracesSync.watch(ctx, core, (session) =>
      Effect.all([status.privacy(session.location), status.usage(session.location)], { discard: true }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("traces.host turn follow-up failed", { cause })),
        Effect.forkIn(scope),
        Effect.asVoid,
      ),
    )
    yield* TracesCommand.register(ctx, core, status)

    // A sign-in, sign-out or account switch drops the previous account's gateway token and catalog.
    yield* ProviderRefresh.onSwitch(
      TracesProvider.integrationID,
      Effect.gen(function* () {
        core.gateway.reset()
        yield* provider.refresh()
        if (yield* signedIn) yield* status.privacy(ctx.location)
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to apply a traces.host sign-in", { cause }))),
    )
    // Startup never waits on the network: the cached catalog serves until this first refresh lands.
    yield* provider
      .refresh()
      .pipe(
        Effect.andThen(Effect.sleep(catalogInterval)),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
} satisfies PluginInternal.InternalPlugin)
