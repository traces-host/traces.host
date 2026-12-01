export * as TracesCommand from "./command.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Session } from "../../session.js"
import { TracesCore } from "./core.js"
import type { TracesStatus } from "./status.js"
import type { AgentCore, SyncSessionStatus } from "./vendor/agent-core.js"

export const nerStorageKey = "ner-download"
const usage = "Usage: /traces [status | sync | ner on | ner off]"

/** `/traces`: the current session's sync status, an immediate sync, and the NER model download opt-in. */
export const register = Effect.fn("TracesCommand.register")(function* (
  ctx: Context,
  core: AgentCore,
  status: TracesStatus.Reporter,
) {
  const sessions = yield* Session.Service
  const root = (sessionID: Session.ID): Effect.Effect<Session.Info, Session.NotFoundError> =>
    sessions.get(sessionID).pipe(Effect.flatMap((info) => (info.parentID ? root(info.parentID) : Effect.succeed(info))))

  yield* ctx.command.transform((editor) => {
    editor.add({
      name: "traces",
      description: "traces.host sync status [sync|ner on|ner off]",
      execute: (input) =>
        Effect.gen(function* () {
          const session = yield* root(input.sessionID)
          const say = (message: string, variant: "info" | "success" | "warning" = "info") =>
            status.toast(session.location, { message, variant, duration: 15_000 })
          const args = input.prompt.text.trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ")
          if (args === "" || args === "status") return yield* say(describe(core.sync.status(session.id)))
          if (args === "sync")
            return yield* say(describe(yield* TracesCore.promise(() => core.sync.syncNow(session.id))))
          if (args === "ner on") {
            yield* ctx.storage.set(nerStorageKey, true)
            return yield* say("The NER redaction model may download on the next sync. It's shared with the traces CLI.")
          }
          if (args === "ner off") {
            yield* ctx.storage.set(nerStorageKey, false)
            return yield* say(
              "NER model downloads are off. A model already downloaded by the traces CLI is still used.",
            )
          }
          return yield* Effect.fail(new Error(usage))
        }),
    })
  })
})

function describe(status: SyncSessionStatus | null) {
  if (!status) return "This session hasn't synced yet. It syncs to traces.host as a private draft after each turn."
  const at = (iso: string | null) =>
    iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""
  switch (status.state) {
    case "idle":
    case "scheduled":
    case "syncing":
      return "Syncing this session to traces.host as a private draft."
    case "synced":
      return `Synced private draft at ${at(status.lastSyncedAt)}: ${status.traceUrl ?? "traces.host"}`
    case "blocked":
      return `Sync blocked, nothing was uploaded: ${status.lastError ?? "redaction found something it couldn't make safe"}`
    case "retrying":
      return `Sync failed (${status.lastError ?? "unknown error"}); retrying at ${at(status.nextAttemptAt)}.`
    case "detached":
      return "This session's trace was deleted on traces.host, so it no longer syncs."
    case "signed_out":
      return "Signed out of traces.host. Run /connect and choose traces.host to sync."
  }
}
