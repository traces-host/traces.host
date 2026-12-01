export * as TracesStatus from "./status.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Location } from "@opencode/schema/location"
import { TuiEvent } from "@opencode/schema/tui-event"
import { Clock, Effect, Scope, Stream } from "effect"
import { Bus } from "../../bus.js"
import { Session } from "../../session.js"
import { TracesCore } from "./core.js"
import type { AgentCore } from "./vendor/agent-core.js"

type Variant = "info" | "success" | "warning" | "error"
type Notice = { readonly message: string; readonly variant: Variant; readonly duration?: number }
export type Usage = Awaited<ReturnType<AgentCore["gateway"]["usage"]>>
export type UsageWindow = Usage["windows"][number]

export const signInMessage = "Sign in to traces.host to use Traces Code: run /connect and choose traces.host."

const usageCheckInterval = 60_000
/** "Using credit" is shown at most once per session in this long. */
const creditNoticeInterval = 60 * 60_000
export const windowNames: Record<string, string> = { "5h": "5-hour", week: "weekly" }

/**
 * User-facing status. A server plugin has no status line of its own, so messages go out as `tui.toast.show` events
 * on the Location they concern, which the TUI shows for the directory it has open. Everything is logged as well.
 */
export const make = Effect.fn("TracesStatus.make")(function* (core: AgentCore) {
  const bus = yield* Bus.Service
  const warned = new Set<string>()
  const creditNoticeAt = new Map<string, number>()
  const state: { usageCheckedAt: number; balance: number | undefined } = { usageCheckedAt: 0, balance: undefined }

  const toast = (location: Location.Ref, input: Notice) =>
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

  /** Once per window, level and reset time, when a usage window passes 80% or 100% of its limit. */
  const windowNotices = (usage: Usage, now: number): Notice[] =>
    usage.windows.flatMap((window) => {
      if (window.limitUsd === null || window.limitUsd <= 0) return []
      const ratio = window.spentUsd / window.limitUsd
      const level = ratio >= 1 ? 100 : ratio >= 0.8 ? 80 : 0
      const key = `${window.kind}:${window.resetsAt}:${level}`
      if (level === 0 || warned.has(key)) return []
      warned.add(key)
      return [
        {
          message: usageMessage(window, level, ratio, now),
          variant: level === 100 ? ("error" as const) : ("warning" as const),
          duration: 15_000,
        },
      ]
    })

  /**
   * Credit is spent before the windows, so a balance lower than at the last check means turns were paid from it.
   * "Using credit" is shown at most once per session an hour; reaching zero is always reported. The first check
   * after startup or a sign-in only records the balance.
   */
  const creditNotices = (usage: Usage, sessionID: string, now: number): Notice[] => {
    const balance = usage.credit.balanceUsd
    const previous = state.balance
    state.balance = balance
    if (previous === undefined || balance >= previous) return []
    if (balance <= 0) return [{ message: "Credit used up, now on your normal limits.", variant: "info" }]
    const last = creditNoticeAt.get(sessionID)
    if (last !== undefined && now - last < creditNoticeInterval) return []
    for (const [id, at] of creditNoticeAt) if (now - at >= creditNoticeInterval) creditNoticeAt.delete(id)
    creditNoticeAt.set(sessionID, now)
    return [{ message: `Using credit (${usd(balance)} left).`, variant: "info" }]
  }

  /**
   * Checks usage after a turn of `sessionID` (a root session), at most once a minute, and shows the window and
   * credit notices it calls for on `location`.
   */
  const usage = (location: Location.Ref, sessionID: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (now - state.usageCheckedAt < usageCheckInterval) return
      state.usageCheckedAt = now
      const result = yield* TracesCore.promise(() => core.gateway.usage())
      yield* Effect.forEach(
        [...windowNotices(result, now), ...creditNotices(result, sessionID, now)],
        (notice) => toast(location, notice),
        { discard: true },
      )
    }).pipe(Effect.catchCause((cause) => Effect.logDebug("failed to check traces.host usage", { cause })))

  /** Forgets what the previous account's usage looked like (after a sign-in, sign-out or account switch). */
  const reset = () =>
    Effect.sync(() => {
      warned.clear()
      creditNoticeAt.clear()
      state.usageCheckedAt = 0
      state.balance = undefined
    })

  return { toast, usage, reset }
})

export type Reporter = Effect.Success<ReturnType<typeof make>>

/**
 * Checks usage whenever a root session finishes a turn, whether it succeeded, failed or was interrupted. Subagent
 * sessions run inside their root's turn, so their executions are skipped.
 */
export const watch = Effect.fn("TracesStatus.watch")(function* (ctx: Context, status: Reporter) {
  const sessions = yield* Session.Service
  const scope = yield* Scope.Scope
  yield* ctx.event
    .subscribe({
      types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const session = yield* sessions.get(event.data.sessionID)
          if (session.parentID) return
          // The check waits on the network; the next event shouldn't.
          yield* status.usage(session.location, session.id).pipe(Effect.forkIn(scope), Effect.asVoid)
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("traces.host turn follow-up failed", { sessionID: event.data.sessionID, cause }),
          ),
        ),
      ),
      Effect.catchCause((cause) => Effect.logError("traces.host turn watcher stopped", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    )
})

/** "$1.23", or "less than $0.01" for a positive amount that rounds to zero. */
export function usd(value: number) {
  if (value > 0 && value < 0.005) return "less than $0.01"
  return `$${value.toFixed(2)}`
}

function usageMessage(window: UsageWindow, level: number, ratio: number, now: number) {
  const name = windowNames[window.kind] ?? window.kind
  const resets = window.resetsAt ? ` It resets ${formatTime(new Date(window.resetsAt), now)}.` : ""
  if (level === 100) return `You've used your ${name} traces.host inference budget.${resets}`
  return `You've used ${Math.floor(ratio * 100)}% of your ${name} traces.host inference budget.${resets}`
}

/** "at 14:00" within the next 20 hours, otherwise "on Mon, Dec 7 at 14:00". */
export function formatTime(date: Date, now: number) {
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  if (date.getTime() - now < 20 * 60 * 60 * 1000) return `at ${time}`
  return `on ${date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} at ${time}`
}
