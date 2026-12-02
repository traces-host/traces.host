export * as TracesPlugin from "./plugin.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Duration, Effect, Scope } from "effect"
import type { AppProcess } from "@opencode/util/process"
import { Bus } from "../../bus.js"
import type { Form } from "../../form.js"
import { Session } from "../../session.js"
import type { PluginInternal } from "../internal.js"
import { ProviderRefresh } from "../provider/refresh.js"
import { TracesCommand } from "./command.js"
import { TracesCore } from "./core.js"
import { TracesIntegration } from "./integration.js"
import { TracesProvider } from "./provider.js"
import { TracesSigning } from "./signing.js"
import { TracesStatus } from "./status.js"
import { TracesUpload } from "./upload.js"
import { SessionRoots } from "./vendor/agent-core.js"

const catalogInterval = Duration.minutes(10)

/**
 * Traces Code's only provider. Built in and guarded, so repository config can't remove it. The business logic lives in
 * the vendored `@traces-host/agent-core`; this plugin connects it to OpenCode. Sessions are only uploaded when the user
 * asks (`/traces upload`), by the user's own traces CLI, which redacts them first.
 */
export const Plugin = define<Bus.Service | Session.Service | Form.Service | AppProcess.Service | Scope.Scope>({
  id: "traces.provider.traces",
  effect: Effect.fn(function* (ctx) {
    const sessions = yield* Session.Service
    const context = yield* Effect.context<Session.Service>()
    const run = Effect.runPromiseWith(context)
    const runFork = Effect.runForkWith(context)
    const logger = {
      debug: (message: string, data?: Record<string, unknown>) => void runFork(Effect.logDebug(message, data ?? {})),
      info: (message: string, data?: Record<string, unknown>) => void runFork(Effect.logInfo(message, data ?? {})),
      warn: (message: string, data?: Record<string, unknown>) => void runFork(Effect.logWarning(message, data ?? {})),
      error: (message: string, data?: Record<string, unknown>) => void runFork(Effect.logError(message, data ?? {})),
    }

    const acquired = yield* TracesCore.acquire({
      version: ctx.app.version,
      host: {
        getApiKey: () => run(TracesIntegration.apiKey(ctx)),
        onUnauthorized: () => void runFork(TracesIntegration.rejected(ctx)),
        logger,
      },
    }).pipe(
      Effect.map((core) => ({ core })),
      Effect.catch((cause) => Effect.logError("traces.host is unavailable", { cause }).pipe(Effect.as(undefined))),
    )
    if (!acquired) return
    const core = acquired.core

    // Subagent requests are signed with their root session; a session's parent comes from the session store.
    const roots = new SessionRoots({
      parentOf: (id) => run(sessions.get(Session.ID.make(id)).pipe(Effect.map((info) => info.parentID ?? null))),
      logger,
    })
    const status = yield* TracesStatus.make(core)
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
            : "traces.host inference is switched off for now.",
          variant: enabled ? "success" : "warning",
        }),
    })
    yield* TracesSigning.register(ctx, core, roots)
    yield* TracesStatus.watch(ctx, status)
    const upload = yield* TracesUpload.make({ core, status, roots, version: ctx.app.version })
    yield* TracesCommand.register(ctx, { core, status, roots, upload })

    // A sign-in, sign-out or account switch drops the previous account's gateway token, catalog and usage.
    yield* ProviderRefresh.onSwitch(
      TracesProvider.integrationID,
      Effect.gen(function* () {
        core.gateway.reset()
        yield* status.reset()
        yield* provider.refresh()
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
