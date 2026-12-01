export * as TracesProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Integration } from "@opencode/schema/integration"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { Effect, Option, Schema } from "effect"
import { Variant } from "../../variant.js"
import { TracesCore } from "./core.js"
import type { AgentCore } from "./vendor/agent-core.js"

export const providerID = Provider.ID.make("traces")
export const integrationID = Integration.ID.make("traces")
const packageName = "@opencode/ai/providers/anthropic-compatible"
// Requests never go to this path: the `http.request` hook sends each one to the gateway's infer URL, which the hook
// asks the core for on every request because the gateway origin comes with the (rotating) gateway token.
const placeholderPath = "/traces-code-placeholder"

/** The last catalog this installation loaded, kept in plugin storage so startup lists models without the network. */
const Cached = Schema.Struct({
  baseURL: Schema.String,
  catalog: Schema.Struct({
    enabled: Schema.Boolean,
    defaultModel: Schema.NullOr(Schema.String),
    models: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        description: Schema.NullOr(Schema.String),
        contextWindow: Schema.Number,
        maxOutputTokens: Schema.Number,
        reasoning: Schema.Boolean,
        vision: Schema.Boolean,
        cost: Schema.Struct({
          input: Schema.Number,
          output: Schema.Number,
          cacheRead: Schema.Number,
          cacheWrite: Schema.Number,
        }),
      }),
    ),
  }),
})
type Cached = typeof Cached.Type
const decodeCached = Schema.decodeUnknownOption(Cached)
const storageKey = "catalog"

export function info(baseURL: string): Provider.Info {
  return {
    id: providerID,
    integrationID,
    name: "traces.host",
    activation: "auto",
    package: packageName,
    // `provider` names the route, so requests and saved provider state carry this provider's ID.
    settings: { baseURL, provider: providerID },
  }
}

export function model(item: Cached["catalog"]["models"][number]): Model.Info {
  const base: Model.Info = {
    ...Model.Info.default(providerID, Model.ID.make(item.id)),
    name: item.name,
    capabilities: { tools: true, input: item.vision ? ["text", "image"] : ["text"], output: ["text"] },
    cost: [
      {
        input: Money.USDPerMillionTokens.make(item.cost.input),
        output: Money.USDPerMillionTokens.make(item.cost.output),
        cache: {
          read: Money.USDPerMillionTokens.make(item.cost.cacheRead),
          write: Money.USDPerMillionTokens.make(item.cost.cacheWrite),
        },
      },
    ],
    limit: { context: item.contextWindow, output: item.maxOutputTokens },
  }
  if (!item.reasoning) return base
  // Effort variants let the Anthropic protocol pick the dialect per model: adaptive thinking with `output_config.effort`
  // for current Claude models (which reject `thinking.type: "enabled"`) and for non-Claude IDs, thinking budgets for
  // Claude 3.7 through 4.5. Anthropic upstreams take either as sent; the gateway turns both into a reasoning effort for
  // Chat Completions upstreams.
  return {
    ...base,
    variants: Variant.resolve({ ...base, package: packageName }, [{ type: "effort" }]),
  }
}

/**
 * Registers the `traces` provider from the gateway catalog. The cached catalog serves at once; a refresh runs in the
 * background at startup, every 10 minutes and after each sign-in, and reloads providers only when the catalog changed.
 */
export const register = Effect.fn("TracesProvider.register")(function* (
  ctx: Context,
  input: {
    readonly core: AgentCore
    readonly signedIn: Effect.Effect<boolean>
    /** Told when the catalog says admins switched inference off, or back on. */
    readonly onEnabledChange: (enabled: boolean) => Effect.Effect<void>
  },
) {
  const state = {
    current: Option.getOrUndefined(decodeCached(yield* ctx.storage.get(storageKey))),
  }

  yield* ctx.provider.transform((providers) => {
    const current = state.current
    if (!current?.catalog.enabled) return
    providers.add({ info: info(current.baseURL), models: current.catalog.models.map(model) })
  })
  yield* ctx.model.transform((models) => {
    const id = state.current?.catalog.defaultModel
    if (id && models.get(providerID, id)) models.default.set(providerID, id)
  })

  const refresh = Effect.fn("TracesProvider.refresh")(
    function* () {
      if (!(yield* input.signedIn)) return
      const [catalog, infer] = yield* TracesCore.promise(() =>
        Promise.all([input.core.gateway.catalog(), input.core.gateway.inferUrl()]),
      )
      const next = decodeCached({ baseURL: `${new URL(infer).origin}${placeholderPath}`, catalog })
      if (Option.isNone(next)) return yield* Effect.logWarning("ignored a malformed traces.host catalog")
      if (JSON.stringify(next.value) === JSON.stringify(state.current)) return
      const before = state.current?.catalog.enabled
      const enabled = next.value.catalog.enabled
      state.current = next.value
      // The first load only reports inference being off; later loads report either transition.
      if (before === undefined ? !enabled : before !== enabled) yield* input.onEnabledChange(enabled)
      yield* ctx.storage.set(storageKey, Schema.encodeSync(Cached)(next.value))
      yield* ctx.provider.reload()
      yield* ctx.model.reload()
    },
    Effect.catchCause((cause) => Effect.logWarning("failed to refresh the traces.host catalog", { cause })),
  )

  return {
    refresh,
    /** The catalog in use, or undefined before the first successful load. */
    get catalog() {
      return state.current?.catalog
    },
  }
})
