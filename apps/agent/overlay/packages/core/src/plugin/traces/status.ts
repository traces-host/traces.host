export * as TracesStatus from "./status.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Location } from "@opencode/schema/location"
import { TuiEvent } from "@opencode/schema/tui-event"
import { Clock, Effect } from "effect"
import { Bus } from "../../bus.js"
import { Session } from "../../session.js"
import { TracesCore } from "./core.js"
import type { AgentCore, SyncEvent } from "./vendor/agent-core.js"

type Variant = "info" | "success" | "warning" | "error"
type UsageWindow = Awaited<ReturnType<AgentCore["gateway"]["usage"]>>["windows"][number]

export const privacyMessage =
  "Sessions sync to traces.host as private drafts after local redaction; nothing is public until you publish it."
export const signInMessage = "Sign in to traces.host to use Traces Code: run /connect and choose traces.host."

const usageCheckInterval = 60_000
const windowNames: Record<string, string> = { "5h": "5-hour", week: "weekly" }

/**
 * User-facing status. A server plugin has no status line of its own, so messages go out as `tui.toast.show` events
 * on the Location they concern, which the TUI shows for the directory it has open. Everything is logged as well.
 */
export const make = Effect.fn("TracesStatus.make")(function* (ctx: Context, core: AgentCore) {
  const bus = yield* Bus.Service
  const sessions = yield* Session.Service
  const announced = new Set<string>()
  const warned = new Set<string>()
  const state = { signedOut: false, usageCheckedAt: 0 }

  const toast = (
    location: Location.Ref,
    input: { readonly message: string; readonly variant: Variant; readonly duration?: number },
  ) =>
    Effect.logInfo("traces.host status", { message: input.message }).pipe(
      Effect.andThen(
        bus.publish(
          TuiEvent.ToastShow,
          { title: "traces.host", message: input.message, variant: input.variant, duration: input.duration ?? 8_000 },
          { location: { directory: location.directory, workspaceID: location.workspaceID } },
        ),
      ),
      Effect.asVoid,
    )

  const message = (event: SyncEvent) => {
    const status = event.status
    if (status.state === "synced" && status.traceUrl && !announced.has(status.sessionId)) {
      announced.add(status.sessionId)
      return { message: `Synced private draft: ${status.traceUrl}`, variant: "success" as const }
    }
    if (status.state === "blocked" && event.previous !== "blocked") {
      const reason =
        status.lastError ??
        status.riskFlags.find((flag) => flag.severity === "high")?.message ??
        "redaction found something it couldn't make safe"
      return { message: `Sync blocked, nothing was uploaded: ${reason}`, variant: "warning" as const, duration: 15_000 }
    }
    if (status.state === "signed_out" && !state.signedOut) {
      state.signedOut = true
      return { message: signInMessage, variant: "warning" as const, duration: 15_000 }
    }
    if (status.state === "detached" && event.previous !== "detached")
      return {
        message: "This session's trace was deleted on traces.host, so it no longer syncs.",
        variant: "info" as const,
      }
    return undefined
  }

  /** Reports one sync state change on the Location of the session it concerns. */
  const sync = (event: SyncEvent) =>
    Effect.gen(function* () {
      if (event.status.state !== "signed_out") state.signedOut = false
      yield* Effect.logDebug("traces.host sync status", {
        sessionID: event.sessionId,
        state: event.status.state,
        previous: event.previous,
        error: event.status.lastError,
      })
      const next = message(event)
      if (!next) return
      const session = yield* sessions.get(Session.ID.make(event.sessionId))
      yield* toast(session.location, next)
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to report traces.host sync status", { cause })))

  /** Shown once per installation: after the first sign-in or the first finished turn, whichever comes first. */
  const privacy = (location: Location.Ref) =>
    Effect.gen(function* () {
      if ((yield* ctx.storage.get("privacy-notice")) === true) return
      yield* ctx.storage.set("privacy-notice", true)
      yield* toast(location, { message: privacyMessage, variant: "info", duration: 15_000 })
    })

  /** Warns once per window, level and reset time when a usage window passes 80% or 100% of its limit. */
  const usage = (location: Location.Ref) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (now - state.usageCheckedAt < usageCheckInterval) return
      state.usageCheckedAt = now
      const result = yield* TracesCore.promise(() => core.gateway.usage())
      yield* Effect.forEach(
        result.windows.flatMap((window) => {
          if (window.limitUsd === null || window.limitUsd <= 0) return []
          const ratio = window.spentUsd / window.limitUsd
          const level = ratio >= 1 ? 100 : ratio >= 0.8 ? 80 : 0
          const key = `${window.kind}:${window.resetsAt}:${level}`
          if (level === 0 || warned.has(key)) return []
          warned.add(key)
          return [{ window, level, ratio }]
        }),
        (item) =>
          toast(location, {
            message: usageMessage(item.window, item.level, item.ratio, now),
            variant: item.level === 100 ? "error" : "warning",
            duration: 15_000,
          }),
        { discard: true },
      )
    }).pipe(Effect.catchCause((cause) => Effect.logDebug("failed to check traces.host usage", { cause })))

  return { toast, sync, privacy, usage }
})

export type Reporter = Effect.Success<ReturnType<typeof make>>

function usageMessage(window: UsageWindow, level: number, ratio: number, now: number) {
  const name = windowNames[window.kind] ?? window.kind
  const resets = window.resetsAt ? ` It resets ${formatReset(new Date(window.resetsAt), now)}.` : ""
  if (level === 100) return `You've used your ${name} traces.host inference budget.${resets}`
  return `You've used ${Math.floor(ratio * 100)}% of your ${name} traces.host inference budget.${resets}`
}

function formatReset(date: Date, now: number) {
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  if (date.getTime() - now < 20 * 60 * 60 * 1000) return `at ${time}`
  return `on ${date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} at ${time}`
}
