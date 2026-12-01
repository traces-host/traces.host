export * as TracesSync from "./sync.js"

import path from "path"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema, Stream } from "effect"
import { Session } from "../../session.js"
import { SessionTransfer } from "../../session/transfer.js"
import type { AgentCore, SessionBundle, SessionTransferJson } from "./vendor/agent-core.js"

const encode = Schema.encodeSync(SessionTransfer.Data)
const json = (data: SessionTransfer.Data): SessionTransferJson => {
  const encoded = encode(data)
  return { info: encoded.info, messages: [...encoded.messages] }
}
const pageSize = 200

/**
 * Builds the bundle the core uploads: the root session and every descendant at any depth, each exported as
 * `SessionTransfer.export` writes it for `traces-code import`, encoded to plain JSON. Null when the root is gone.
 */
export const load = Effect.fn("TracesSync.load")(
  function* (sessionID: Session.ID, agentVersion: string) {
    const sessions = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const children = (parentID: Session.ID) =>
      Effect.gen(function* () {
        const found: Session.Info[] = []
        let cursor: Session.ListCursor | undefined
        do {
          const page = yield* sessions.list({ parentID, limit: pageSize, cursor })
          found.push(...page.data)
          cursor = page.cursor.next
        } while (cursor)
        return found
      })
    const root = yield* transfer.export({ sessionID })
    // Breadth first; `seen` guards against a parent link cycle in a damaged database.
    const seen = new Set<string>([root.info.id])
    const descendants: SessionTransfer.Data[] = []
    let level = [root.info.id]
    while (level.length > 0) {
      const next = (yield* Effect.forEach(level, children, { concurrency: 4 }))
        .flat()
        .filter((child) => !seen.has(child.id))
      next.forEach((child) => seen.add(child.id))
      descendants.push(
        ...(yield* Effect.forEach(next, (child) => transfer.export({ sessionID: child.id }), { concurrency: 4 })),
      )
      level = next.map((child) => child.id)
    }
    return {
      root: json(root),
      descendants: descendants.map(json),
      agentVersion,
      projectRoot: projectDirectory(root.info),
    } satisfies SessionBundle
  },
  Effect.catchTag("Session.NotFoundError", () => Effect.succeed(null)),
)

/** A session's location is its project directory joined with its subpath; this undoes the join. */
function projectDirectory(info: Session.Info) {
  const subpath = info.subpath?.split("/").filter(Boolean) ?? []
  return path.resolve(info.location.directory, ...subpath.map(() => ".."))
}

/**
 * Tells the core whenever a root session finishes a turn, whether it succeeded, failed or was interrupted. Child
 * sessions (subagents) sync with their root, so their executions are skipped. `afterTurn` runs for each root turn.
 */
export const watch = Effect.fn("TracesSync.watch")(function* (
  ctx: Context,
  core: AgentCore,
  afterTurn: (session: Session.Info) => Effect.Effect<void>,
) {
  const sessions = yield* Session.Service
  yield* ctx.event
    .subscribe({
      types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    })
    .pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const session = yield* sessions.get(event.data.sessionID)
          if (session.parentID) return
          core.sync.turnEnded(session.id)
          yield* afterTurn(session)
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to schedule a traces.host sync", { sessionID: event.data.sessionID, cause }),
          ),
        ),
      ),
      Effect.catchCause((cause) => Effect.logError("traces.host turn watcher stopped", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    )
})
