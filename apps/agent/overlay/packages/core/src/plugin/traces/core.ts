export * as TracesCore from "./core.js"

import { Effect } from "effect"
import { createAgentCore, type AgentCore, type AgentCoreOptions } from "./vendor/agent-core.js"

/** traces.host origin. `TRACES_API_URL` points a development build at another deployment, as it does for the traces CLI. */
export const apiUrl = (process.env.TRACES_API_URL ?? "https://traces.host").replace(/\/+$/, "")

/** Runs a core call; its rejection becomes the failure as is, so messages reach logs and users unchanged. */
export const promise = <A>(evaluate: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })

/** The gateway rejects clients it can't place on a version, so source checkouts ("local") report a prerelease. */
export const clientVersion = (version: string) => (/^\d+\.\d+\.\d+/.test(version) ? version : "0.0.0-local")

/**
 * What one plugin instance lends the shared core. Each callback runs in that instance's Effect context, so the core
 * keeps working while any Location that loaded the plugin is open.
 */
export type Host = Pick<
  AgentCoreOptions,
  "getApiKey" | "loadSession" | "onUnauthorized" | "confirmModelDownload" | "onStatus" | "logger"
>

type Shared = { readonly core: AgentCore; readonly hosts: Host[] }

// One background server serves every Location a TUI opens, and each Location activates its own plugin instance.
// They all share the sync state file, so the process runs one core per state directory and the instances lend it
// their services. The first live instance answers the core's callbacks.
const shared = new Map<string, Shared>()
// A core being disposed still flushes the state file; a new one waits for it before resuming.
let disposing = Promise.resolve()

function make(input: { readonly stateDir: string; readonly version: string; readonly host: Host }): Shared {
  const hosts = [input.host]
  const primary = () => hosts[0]
  const core = createAgentCore({
    apiUrl,
    clientVersion: clientVersion(input.version),
    stateDir: input.stateDir,
    getApiKey: () => primary()?.getApiKey() ?? Promise.resolve(null),
    loadSession: (sessionID) => primary()?.loadSession(sessionID) ?? Promise.resolve(null),
    onUnauthorized: () => primary()?.onUnauthorized?.(),
    confirmModelDownload: (info) => primary()?.confirmModelDownload?.(info) ?? Promise.resolve(false),
    onStatus: (event) => primary()?.onStatus?.(event),
    logger: {
      debug: (msg, data) => primary()?.logger?.debug(msg, data),
      info: (msg, data) => primary()?.logger?.info(msg, data),
      warn: (msg, data) => primary()?.logger?.warn(msg, data),
      error: (msg, data) => primary()?.logger?.error(msg, data),
    },
  })
  return { core, hosts }
}

/**
 * The process's agent core for `stateDir`, created on first use and disposed when the last plugin scope using it
 * closes. Fails when the vendored core can't start, which leaves Traces Code without a provider rather than without a
 * server.
 */
export const acquire = (input: { readonly stateDir: string; readonly version: string; readonly host: Host }) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const existing = shared.get(input.stateDir)
        if (existing) {
          existing.hosts.push(input.host)
          return existing.core
        }
        const created = make(input)
        shared.set(input.stateDir, created)
        void disposing
          .then(() => created.core.sync.resume())
          .catch((cause) => input.host.logger?.error("failed to resume pending syncs", { cause: String(cause) }))
        return created.core
      },
      catch: (cause) => new Error("failed to start the traces.host agent core", { cause }),
    }),
    (core) =>
      Effect.promise(() => {
        const current = shared.get(input.stateDir)
        if (!current || current.core !== core) return Promise.resolve()
        current.hosts.splice(current.hosts.indexOf(input.host), 1)
        if (current.hosts.length > 0) return Promise.resolve()
        shared.delete(input.stateDir)
        disposing = disposing
          .then(() => core.dispose())
          .catch((cause) => input.host.logger?.error("failed to dispose the agent core", { cause: String(cause) }))
        return disposing
      }),
  )
