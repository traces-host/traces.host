export * as TracesCommand from "./command.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Clock, Effect } from "effect"
import { Session } from "../../session.js"
import { TracesCliProcess } from "./cli.js"
import { TracesCore } from "./core.js"
import { TracesStatus } from "./status.js"
import type { TracesUpload } from "./upload.js"
import {
  type AgentCore,
  INSTALL_CLI_COMMAND,
  parseTracesCommand,
  type SessionRoots,
  TRACES_COMMAND_USAGE,
} from "./vendor/agent-core.js"

/**
 * `/traces`: the signed-in account, the usage windows and credit. `/traces upload` and `/traces publish` upload the
 * session (the root with all its subagents) through the user's installed traces CLI, which redacts it on this
 * computer; see TracesUpload. Traces Code itself never reads, redacts or sends a session.
 */
export const register = Effect.fn("TracesCommand.register")(function* (
  ctx: Context,
  input: {
    readonly core: AgentCore
    readonly status: TracesStatus.Reporter
    readonly roots: SessionRoots
    readonly upload: TracesUpload.Uploader
  },
) {
  const sessions = yield* Session.Service

  yield* ctx.command.transform((editor) => {
    editor.add({
      name: "traces",
      description: "traces.host account and usage; `upload` or `publish` this session",
      execute: (invocation) =>
        Effect.gen(function* () {
          const command = parseTracesCommand(invocation.prompt.text)
          // The upload asks the user through forms, so it runs on its own and the command returns at once.
          if (command.action === "upload") return yield* input.upload.start(invocation.sessionID, command.publish)
          const session = yield* sessions.get(invocation.sessionID)
          if (command.action === "help") {
            const lines = command.unknown
              ? [`Unknown: /traces ${command.unknown}`, ...TRACES_COMMAND_USAGE]
              : TRACES_COMMAND_USAGE
            return yield* input.status.toast(session.location, {
              message: lines.join("\n"),
              variant: "info",
              duration: 15_000,
            })
          }
          const root = yield* TracesCore.promise(() => input.roots.root(invocation.sessionID))
          const now = yield* Clock.currentTimeMillis
          const lines = yield* account(input.core, now)
          lines.push(
            "",
            "Share this session: /traces upload (a private draft) or /traces publish.",
            TracesCliProcess.locate()
              ? `Both use your traces CLI, which redacts it on this computer (or run: traces upload ${root}).`
              : `Both need the traces CLI: ${INSTALL_CLI_COMMAND}`,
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
