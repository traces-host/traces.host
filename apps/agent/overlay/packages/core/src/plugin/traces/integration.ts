export * as TracesIntegration from "./integration.js"

import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { activeCredential } from "../provider/credential-settings.js"
import { TracesCore } from "./core.js"
import { integrationID } from "./provider.js"
import type { AgentCore } from "./vendor/agent-core.js"

const methodID = Integration.MethodID.make("device")

/** The device sign-in: traces.host mints an API key named "Traces Code", which the credential store keeps. */
export function device(core: AgentCore) {
  return {
    integrationID,
    method: { id: methodID, type: "oauth", label: "Sign in with traces.host" },
    authorize: () =>
      TracesCore.promise(() => core.auth.startDeviceLogin()).pipe(
        Effect.map((login) => ({
          mode: "auto" as const,
          url: login.verificationUrl,
          instructions: `Enter code: ${login.userCode}`,
          expiresAt: login.expiresAt.getTime(),
          // Closing the attempt interrupts the wait, which aborts its polling.
          callback: TracesCore.promise((signal) => login.wait(signal)).pipe(
            Effect.map((result) =>
              Credential.OAuth.make({
                type: "oauth",
                methodID,
                access: result.apiKey,
                // traces.host API keys don't expire or rotate; `expires: 0` means the issuer gave no lifetime.
                refresh: "",
                expires: 0,
                metadata: { server: TracesCore.apiUrl },
              }),
            ),
          ),
        })),
      ),
    label: () => "traces.host",
  } satisfies IntegrationOAuthMethodRegistration
}

/** Registers the `traces` integration: the device sign-in, plus a pasted API key for machines without a browser. */
export const register = (ctx: Context, core: AgentCore) =>
  ctx.integration.transform((editor) => {
    editor.update(integrationID, (integration) => {
      integration.name = "traces.host"
    })
    editor.method.update(device(core))
    editor.method.update({ integrationID, method: { type: "key", label: "traces.host API key" } })
  })

/** The stored traces.host API key, or null when signed out. */
export const apiKey = (ctx: Context) =>
  activeCredential(ctx, integrationID).pipe(
    Effect.map(({ credential }) => {
      if (credential?.type === "oauth") return credential.access
      if (credential?.type === "key") return credential.key
      return null
    }),
  )

/** traces.host rejected the key: mark the connection so the TUI offers to sign in again. */
export const rejected = (ctx: Context) =>
  Effect.gen(function* () {
    const connection = yield* ctx.integration.connection.active(integrationID)
    if (!connection) return
    yield* ctx.integration.connection.status({
      integrationID,
      connection,
      status: { status: "needs_auth", message: "Sign in to traces.host again" },
    })
  })
