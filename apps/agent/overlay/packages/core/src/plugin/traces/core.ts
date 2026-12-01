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

/**
 * The gateway rejects clients it can't place on a version, so source checkouts ("local") report `0.0.0-local`. The
 * version gate ignores prerelease tags (`meetsMinimumVersion` in agent-protocol), so this counts as 0.0.0.
 */
export const clientVersion = (version: string) => (/^\d+\.\d+\.\d+/.test(version) ? version : "0.0.0-local")

/**
 * What one plugin instance lends the shared core. Each callback runs in that instance's Effect context, so the core
 * keeps working while any Location that loaded the plugin is open.
 */
export type Host = Pick<AgentCoreOptions, "getApiKey" | "onUnauthorized" | "logger">

type Shared = { readonly core: AgentCore; readonly hosts: Host[] }

// One background server serves every Location a TUI opens, and each Location activates its own plugin instance.
// They share one core, so the process holds one gateway token and one catalog; the instances lend it their services
// and the first live instance answers the core's callbacks.
let shared: Shared | undefined

function make(input: { readonly version: string; readonly host: Host }): Shared {
  const hosts = [input.host]
  const primary = () => hosts[0]
  const core = createAgentCore({
    apiUrl,
    clientVersion: clientVersion(input.version),
    getApiKey: () => primary()?.getApiKey() ?? Promise.resolve(null),
    onUnauthorized: () => primary()?.onUnauthorized?.(),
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
 * The process's agent core, created on first use and dropped when the last plugin scope using it closes. Fails when
 * the vendored core can't start, which leaves Traces Code without a provider rather than without a server.
 */
export const acquire = (input: { readonly version: string; readonly host: Host }) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        if (shared) {
          shared.hosts.push(input.host)
          return shared.core
        }
        shared = make(input)
        return shared.core
      },
      catch: (cause) => new Error("failed to start the traces.host agent core", { cause }),
    }),
    (core) =>
      Effect.sync(() => {
        if (!shared || shared.core !== core) return
        shared.hosts.splice(shared.hosts.indexOf(input.host), 1)
        if (shared.hosts.length === 0) shared = undefined
      }),
  )
