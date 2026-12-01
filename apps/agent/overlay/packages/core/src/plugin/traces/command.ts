export * as TracesCommand from "./command.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Clock, Effect } from "effect"
import { Session } from "../../session.js"
import { TracesCore } from "./core.js"
import { TracesStatus } from "./status.js"
import type { AgentCore, SessionRoots } from "./vendor/agent-core.js"

/**
 * `/traces`: the signed-in account, the usage windows, credit, and how to upload the current session with the traces
 * CLI. The agent never uploads sessions itself; the CLI uploads the root session with all its subagents, redacted on
 * the user's machine and reviewed first, like any other agent's.
 */
export const register = Effect.fn("TracesCommand.register")(function* (
  ctx: Context,
  input: { readonly core: AgentCore; readonly status: TracesStatus.Reporter; readonly roots: SessionRoots },
) {
  const sessions = yield* Session.Service

  yield* ctx.command.transform((editor) => {
    editor.add({
      name: "traces",
      description: "traces.host account, usage, credit and how to upload this session",
      execute: (invocation) =>
        Effect.gen(function* () {
          const session = yield* sessions.get(invocation.sessionID)
          const root = yield* TracesCore.promise(() => input.roots.root(invocation.sessionID))
          const now = yield* Clock.currentTimeMillis
          const lines = yield* account(input.core, now)
          lines.push(
            "",
            `Upload this session with the traces CLI (npm i -g @traces-host/cli):`,
            `traces upload ${root}`,
          )
          yield* input.status.toast(session.location, { message: lines.join("\n"), variant: "info", duration: 30_000 })
        }),
    })
  })
})

/** The account, its usage windows and its credit, as lines; failures become lines too. */
const account = (core: AgentCore, now: number) =>
  Effect.gen(function* () {
    const me = yield* TracesCore.promise(() => core.auth.whoami())
    if (!me) return [TracesStatus.signInMessage]
    const usage = yield* TracesCore.promise(() => core.gateway.usage()).pipe(
      Effect.map((value) => describeUsage(value, now)),
      Effect.catch((cause) => Effect.succeed([`Usage is unavailable right now: ${cause.message}`])),
    )
    return [`Signed in to traces.host as @${me.username}.`, ...usage]
  }).pipe(Effect.catch((cause) => Effect.succeed([`Couldn't reach traces.host: ${cause.message}`])))

export function describeUsage(usage: TracesStatus.Usage, now: number) {
  const lines: string[] = []
  if (usage.blocked) lines.push("Inference is blocked for this account.")
  else if (!usage.enabled) lines.push("traces.host inference is switched off for now.")
  for (const window of usage.windows) {
    const name = TracesStatus.windowNames[window.kind] ?? window.kind
    const spent = TracesStatus.usd(window.spentUsd)
    const used =
      window.limitUsd === null ? `${spent} used, no limit` : `${spent} of ${TracesStatus.usd(window.limitUsd)} used`
    const resets = window.resetsAt ? `, resets ${TracesStatus.formatTime(new Date(window.resetsAt), now)}` : ""
    lines.push(`${name[0]?.toUpperCase()}${name.slice(1)} budget: ${used}${resets}.`)
  }
  const credit = usage.credit
  if (credit.balanceUsd > 0) {
    const expiry = credit.nextExpiry
      ? ` ${TracesStatus.usd(credit.nextExpiry.usd)} expires ${TracesStatus.formatTime(new Date(credit.nextExpiry.at), now)}.`
      : ""
    lines.push(`Credit: ${TracesStatus.usd(credit.balanceUsd)}, used before your budgets.${expiry}`)
  } else lines.push("Credit: none. Publishing Traces Code traces earns credit.")
  if (credit.debtUsd > 0) lines.push(`Debt: ${TracesStatus.usd(credit.debtUsd)}, repaid from future credit.`)
  return lines
}
