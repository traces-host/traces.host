export * as TracesCliProcess from "./cli.js"

import type { AppProcess } from "@opencode/util/process"
import { Cause, Duration, Effect, Queue, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { which } from "../../util/which.js"
import { TracesCore } from "./core.js"
import { LineQueue, type LineTransport, TracesCli } from "./vendor/agent-core.js"

/** Stop waiting for the CLI to exit on its own after this long, then SIGTERM, then SIGKILL. */
const exitGrace = Duration.seconds(2)
const forceKillAfter = Duration.seconds(3)
const stderrLines = 20

/**
 * The traces CLI to run: `TRACES_CLI_PATH`, otherwise `traces` on the server's PATH (cross-platform, including npm's
 * Windows `.cmd` shims). Null when there is none.
 */
export function locate(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.TRACES_CLI_PATH?.trim()
  if (override) return override
  return which("traces", env)
}

/**
 * Starts `traces rpc` in the calling scope, pointed at the same traces.host as Traces Code, and connects to it (an
 * outdated CLI fails with agent-core's CliOutdatedError, which says how to update).
 * Closing the scope shuts the CLI down (and kills it if it doesn't exit). The CLI runs with the user's own login,
 * redaction settings and models; nothing of Traces Code's is passed to it.
 */
export const connect = Effect.fn("TracesCliProcess.connect")(function* (input: {
  readonly processes: AppProcess.Interface
  readonly path: string
  readonly cwd: string
  readonly version: string
}) {
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
  // Lines are queued rather than written to `handle.stdin` directly: the sink closes the stream it is run with, and
  // stdin must stay open for the whole session.
  const outgoing = yield* Queue.unbounded<string, Cause.Done>()
  const lines = new LineQueue()
  const stderr: string[] = []
  const handle = yield* input.processes.spawn(
    ChildProcess.make(input.path, ["rpc", "--api", TracesCore.apiUrl], {
      cwd: input.cwd,
      extendEnv: true,
      stdin: { stream: Stream.encodeText(Stream.fromQueue(outgoing)), endOnDone: true },
      stdout: "pipe",
      stderr: "pipe",
      forceKillAfter,
    }),
  )
  yield* Effect.forkScoped(
    handle.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.sync(() => {
          stderr.push(line)
          if (stderr.length > stderrLines) stderr.shift()
        }),
      ),
      Effect.ignore,
    ),
  )
  yield* Effect.forkScoped(
    handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.sync(() => lines.push(line))),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => lines.end())),
    ),
  )

  const transport: LineTransport = {
    send: (line) => {
      Queue.offerUnsafe(outgoing, `${line}\n`)
    },
    lines,
    stderrTail: () => [...stderr],
    close: () =>
      runPromise(
        Queue.end(outgoing).pipe(
          Effect.andThen(Effect.timeoutOption(handle.exitCode, exitGrace)),
          Effect.andThen(handle.kill({ killSignal: "SIGTERM", forceKillAfter })),
          Effect.ignore,
        ),
      ),
  }

  const connected = yield* TracesCore.promise(() =>
    TracesCli.connect({ transport, client: { name: "traces-code", version: input.version } }),
  )
  yield* Effect.addFinalizer(() => Effect.promise(() => connected.cli.close()))
  return connected.cli
})
