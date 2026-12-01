export * as TracesSigning from "./signing.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { TracesCore } from "./core.js"
import { providerID } from "./provider.js"
import type { AgentCore } from "./vendor/agent-core.js"

/**
 * Sends every `traces` model request to the gateway's infer URL with a gateway token and a per-request signature.
 * The signature covers the exact body bytes, so the hook reads them and rebuilds the request around the same bytes.
 * The response is untouched, so streaming works as for any provider.
 */
export const register = (ctx: Context, core: AgentCore) =>
  ctx.session.hook(
    "http.request",
    (event) =>
      Effect.gen(function* () {
        const request = event.request
        const body = new Uint8Array(yield* Effect.promise(() => request.arrayBuffer()))
        const url = yield* TracesCore.promise(() => core.gateway.inferUrl())
        const signed = yield* TracesCore.promise(() =>
          core.gateway.sign({ method: request.method, url, sessionId: event.sessionID, body }),
        )
        const headers = new Headers(request.headers)
        // The SDK authenticates with the stored traces.host API key; the gateway only takes its own token.
        headers.delete("x-api-key")
        headers.delete("authorization")
        Object.entries(signed).forEach(([name, value]) => headers.set(name, value))
        event.request = new Request(url, {
          method: request.method,
          headers,
          // GET and HEAD requests can't carry a body, not even an empty one.
          body: body.byteLength > 0 ? body : undefined,
          signal: request.signal,
        })
      }).pipe(
        // A request that can't be signed would be rejected anyway, and it carries the API key; never send it.
        Effect.catch((cause) =>
          Effect.die(new Error(`Could not authorize the request with traces.host: ${cause.message}`, { cause })),
        ),
      ),
    { providerID },
  )
