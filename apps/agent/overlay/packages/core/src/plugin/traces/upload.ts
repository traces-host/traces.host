export * as TracesUpload from "./upload.js"

import type { Location } from "@opencode/schema/location"
import { AppProcess } from "@opencode/util/process"
import { Cause, Deferred, Effect, Exit, Scope } from "effect"
import { Form } from "../../form.js"
import { Session } from "../../session.js"
import { TracesCliProcess } from "./cli.js"
import { TracesCore } from "./core.js"
import type { TracesStatus } from "./status.js"
import {
  type AgentCore,
  type CliProtocol,
  blockedMessage,
  downloadQuestion,
  INSTALL_CLI_COMMAND,
  isNerRequiredError,
  isUnchanged,
  nerPartial,
  nerRequiredForm,
  progressMessage,
  resultMessage,
  reviewLines,
  type SessionRoots,
  type TracesCli,
} from "./vendor/agent-core.js"

/** Progress toasts are shown at most this often (a new toast replaces the previous one). */
const progressInterval = 1_500
const resultDuration = 30_000

type Variant = "info" | "success" | "warning" | "error"

/** The user stopped the upload (cancelled a form or declined a required consent). */
class Stopped {
  readonly _tag = "Stopped"
  constructor(
    readonly message: string,
    readonly variant: Variant = "info",
  ) {}
}

/**
 * `/traces upload` and `/traces publish`: the user's installed traces CLI redacts the session (the root and all its
 * subagents) on this computer and uploads it. Traces Code only asks the user, through forms, and relays: it never
 * reads, redacts or sends the session itself, and every consent (disclaimer, Terms, CC0) is the user's own answer.
 */
export const make = Effect.fn("TracesUpload.make")(function* (input: {
  readonly core: AgentCore
  readonly status: TracesStatus.Reporter
  readonly roots: SessionRoots
  readonly version: string
}) {
  const forms = yield* Form.Service
  const sessions = yield* Session.Service
  const processes = yield* AppProcess.Service
  const scope = yield* Scope.Scope
  // One upload per root session at a time.
  const running = new Set<string>()
  // A download the user declined isn't offered again while Traces Code runs.
  const declinedDownload = new Set<string>()

  const start = (sessionID: Session.ID, publish: boolean) =>
    Effect.gen(function* () {
      const session = yield* sessions.get(sessionID)
      const root = yield* TracesCore.promise(() => input.roots.root(sessionID))
      const toast = (message: string, variant: Variant = "info", duration?: number) =>
        input.status.toast(session.location, { message, variant, duration })
      if (running.has(root)) return yield* toast("This session is already being uploaded.")
      running.add(root)
      yield* run({ sessionID, root, location: session.location, publish, toast }).pipe(
        Effect.scoped,
        Effect.catchCause((cause) => report(cause, toast)),
        Effect.ensuring(Effect.sync(() => running.delete(root))),
        Effect.forkIn(scope),
      )
    })

  const run = (job: {
    readonly sessionID: Session.ID
    readonly root: string
    readonly location: Location.Ref
    readonly publish: boolean
    readonly toast: (message: string, variant?: Variant, duration?: number) => Effect.Effect<void>
  }) =>
    Effect.gen(function* () {
      const { toast } = job
      const path = TracesCliProcess.locate()
      if (!path)
        return yield* toast(
          `Install the traces CLI to upload sessions: ${INSTALL_CLI_COMMAND} (Node.js 22.13 or newer), then try again.`,
          "warning",
          20_000,
        )
      yield* toast(`Starting the traces CLI to ${job.publish ? "publish" : "upload"} this session…`)
      const cli = yield* TracesCliProcess.connect({
        processes,
        path,
        cwd: job.location.directory,
        version: input.version,
      })
      const progress = yield* throttledProgress(toast)

      // 1. The CLI's own sign-in.
      let auth = yield* TracesCore.promise(() => cli.request("auth.status", {}))
      if (!auth.loggedIn) {
        const username = yield* signIn(cli, job.sessionID)
        auth = { ...auth, loggedIn: true, username }
      }
      const agentAccount = yield* TracesCore.promise(() => input.core.auth.whoami()).pipe(
        Effect.orElseSucceed(() => null),
      )
      const accountMismatch =
        agentAccount && auth.username && agentAccount.username !== auth.username
          ? { agent: agentAccount.username, cli: auth.username }
          : null

      // 2. The name detector, downloaded only if the user agrees.
      const redaction = yield* TracesCore.promise(() => cli.request("redaction.status", {}))
      const question = downloadQuestion(redaction)
      if (question && !redaction.declined && !declinedDownload.has(redaction.strength)) {
        const answer = yield* ask(job.sessionID, {
          title: "Download the name detector?",
          message: question,
          fields: [{ type: "boolean", key: "download", title: "Download it now", default: true, required: true }],
        })
        if (answer.download === true) {
          const download = yield* TracesCore.promise((signal) =>
            cli.request("redaction.download", {}, { signal, onProgress: progress }),
          )
          for (const warning of download.warnings) yield* toast(warning, "warning", 15_000)
        } else declinedDownload.add(redaction.strength)
      }

      // 3. Redaction, on this computer, by the CLI.
      yield* toast("Redacting the session on your computer…")
      const prepared = yield* TracesCore.promise((signal) =>
        cli.request("prepare", { session: `traces-code:${job.root}` }, { signal, onProgress: progress }),
      )
      if (prepared.blocked) return yield* toast(blockedMessage(prepared), "error", resultDuration)
      const unchanged = (publish: boolean) => {
        if (!isUnchanged(prepared.previous, publish)) return null
        const previous = prepared.previous as CliProtocol.PreviousUpload
        const url = `${TracesCore.apiUrl}/${previous.published ? "t" : "drafts"}/${previous.traceId}`
        return toast(`This session hasn't changed since you last uploaded it: ${url}`, "info", resultDuration)
      }
      const alreadyUploaded = unchanged(job.publish)
      if (alreadyUploaded) return yield* alreadyUploaded

      // 4. Review: what was redacted, draft or publish, and the consents that apply.
      const consent = yield* TracesCore.promise(() => cli.request("consent.status", { publish: false }))
      const active = yield* sessions.active
      let sessionRunning = false
      for (const id of active)
        if ((yield* TracesCore.promise(() => input.roots.root(id)).pipe(Effect.orElseSucceed(() => ""))) === job.root)
          sessionRunning = true
      const review = yield* ask(job.sessionID, {
        title: "Upload this session to traces.host",
        message: reviewLines(prepared, { running: sessionRunning, accountMismatch }).join("\n"),
        fields: [
          {
            type: "string",
            key: "mode",
            title: "Upload as",
            required: true,
            default: job.publish ? "publish" : "draft",
            options: [
              {
                value: "draft",
                label: "Private draft",
                description: "Only you can see it. Review it on traces.host, then publish it there.",
              },
              {
                value: "publish",
                label: "Publish now",
                description: "Public under CC0-1.0 right away. Publishing earns credit.",
              },
            ],
          },
          ...(consent.disclaimerAccepted
            ? []
            : [
                {
                  type: "boolean" as const,
                  key: "disclaimer",
                  title: "I accept the traces.host disclaimer",
                  description: consent.disclaimerText,
                  required: true,
                  default: false,
                },
              ]),
          {
            type: "boolean",
            key: "cc0",
            title: "Publish publicly under CC0-1.0",
            description:
              "Anyone may copy, use and redistribute it, including for AI training. Downloaded copies can't be recalled.",
            required: true,
            default: false,
            when: [{ key: "mode", op: "eq", value: "publish" }],
          },
        ],
      })
      let publish = review.mode === "publish"
      if (!consent.disclaimerAccepted && review.disclaimer !== true)
        return yield* Effect.fail(new Stopped("Not uploaded: the disclaimer wasn't accepted."))
      if (publish && review.cc0 !== true)
        return yield* Effect.fail(new Stopped("Not published: CC0-1.0 wasn't confirmed."))
      const sameAsBefore = unchanged(publish)
      if (sameAsBefore) return yield* sameAsBefore

      // 4b. Publishing needs the name detector unless the user explicitly publishes without it: download it and
      // redact again, redact again with `ner: false`, or upload a private draft instead. When it ran but the
      // session had more text than it scans, publish anyway (redact again with `allowPartialNer`) or a draft.
      let ready = prepared
      if (publish && prepared.nerRequiredForPublish) {
        const status = yield* TracesCore.promise(() => cli.request("redaction.status", {}))
        const form = nerRequiredForm(prepared, status)
        const answer = yield* ask(job.sessionID, {
          title: form.title,
          message: form.message,
          fields: [
            {
              type: "string",
              key: "choice",
              title: "How to continue",
              required: true,
              default: form.defaultChoice,
              options: form.options.map((o) => ({ value: o.value, label: o.label, description: o.description })),
            },
          ],
        })
        if (answer.choice === "draft") {
          publish = false
          const sameDraft = unchanged(false)
          if (sameDraft) return yield* sameDraft
        } else {
          if (answer.choice === "download") {
            const download = yield* TracesCore.promise((signal) =>
              cli.request("redaction.download", {}, { signal, onProgress: progress }),
            )
            for (const warning of download.warnings) yield* toast(warning, "warning", 15_000)
            if (download.ner !== "loaded")
              return yield* Effect.fail(
                new Stopped(
                  "Not published: the name detector couldn't be downloaded or started. Try again, or upload a private draft.",
                  "warning",
                ),
              )
          }
          yield* toast("Redacting the session again…")
          const again = yield* TracesCore.promise((signal) =>
            cli.request(
              "prepare",
              answer.choice === "without"
                ? { session: `traces-code:${job.root}`, ner: false }
                : answer.choice === "partial"
                  ? { session: `traces-code:${job.root}`, allowPartialNer: true }
                  : { session: `traces-code:${job.root}` },
              { signal, onProgress: progress },
            ),
          )
          yield* TracesCore.promise(() => cli.request("release", { prepareId: prepared.prepareId })).pipe(
            Effect.orElseSucceed(() => ({})),
          )
          if (again.blocked) return yield* toast(blockedMessage(again), "error", resultDuration)
          if (again.nerRequiredForPublish)
            return yield* Effect.fail(
              new Stopped(
                nerPartial(again)
                  ? "Not published: the session still has more text than the name detector scans. Upload a private draft instead."
                  : "Not published: name detection still didn't run. Upload a private draft instead.",
                "warning",
              ),
            )
          ready = again
        }
      }

      // 5. Publishing needs the current Terms.
      let termsVersion: string | null | undefined
      if (publish) {
        const terms = (yield* TracesCore.promise(() => cli.request("consent.status", { publish: true }))).terms
        if (terms) {
          const accepted = yield* ask(job.sessionID, {
            title: "Accept the traces.host Terms to publish",
            message: [
              "Publishing requires accepting the traces.host Terms of Service and Disclaimer and having read the Privacy notice:",
              `Terms of Service  ${terms.links.terms}`,
              `Disclaimer        ${terms.links.disclaimer}`,
              `Privacy notice    ${terms.links.privacy}`,
            ].join("\n"),
            fields: [
              { type: "external", key: "read", url: terms.links.terms, title: "Read the Terms of Service" },
              {
                type: "boolean",
                key: "accept",
                title: "I accept the Terms of Service and Disclaimer and have read the Privacy notice",
                required: true,
                default: false,
              },
            ],
          })
          if (accepted.accept !== true)
            return yield* Effect.fail(new Stopped("Not published: the Terms weren't accepted."))
          termsVersion = terms.version
        }
      }

      // 6. Record the consents the user just gave, then upload.
      if (!consent.disclaimerAccepted) yield* TracesCore.promise(() => cli.request("consent.acceptDisclaimer", {}))
      if (termsVersion !== undefined)
        yield* TracesCore.promise(() => cli.request("consent.acceptTerms", { version: termsVersion ?? null }))
      const result = yield* TracesCore.promise((signal) =>
        cli.request("upload", { prepareId: ready.prepareId, publish }, { signal, onProgress: progress }),
      )
      yield* toast(resultMessage(result), result.status === "failed" ? "error" : "success", resultDuration)
    })

  /** Signs the CLI in with its device flow: the form shows the link and code while the CLI waits for approval. */
  const signIn = (cli: TracesCli, sessionID: Session.ID) =>
    Effect.gen(function* () {
      const prompt = yield* Deferred.make<CliProtocol.AuthPromptParams>()
      const login = TracesCore.promise((signal) =>
        cli.request(
          "auth.login",
          {},
          { signal, onAuthPrompt: (p) => void Deferred.doneUnsafe(prompt, Exit.succeed(p)) },
        ),
      )
      // The form stays open until the CLI is signed in; closing it stops the sign-in.
      const form = Deferred.await(prompt).pipe(
        Effect.flatMap((p) =>
          forms.ask({
            sessionID,
            title: "Sign in to the traces CLI",
            metadata: {
              message:
                "Your traces CLI isn't signed in. It uploads the session with its own sign-in.\n" +
                `Open the link, sign in to traces.host and check that the code is ${p.userCode}.`,
            },
            fields: [{ type: "external", key: "signin", url: p.url, title: "Sign in to traces.host" }],
          }),
        ),
        Effect.mapError((cause) => new Error(cause.message)),
        Effect.flatMap((state) =>
          state.status === "cancelled"
            ? Effect.fail(new Stopped("Not uploaded: the sign-in was cancelled."))
            : Effect.never,
        ),
      )
      const result = yield* Effect.raceFirst(login, form)
      return result.username
    })

  /** Asks the user; a cancelled form stops the upload. */
  const ask = (sessionID: Session.ID, form: { title: string; message: string; fields: Form.Fields }) =>
    forms.ask({ sessionID, title: form.title, metadata: { message: form.message }, fields: form.fields }).pipe(
      Effect.mapError((cause) => new Error(cause.message)),
      Effect.flatMap((state) =>
        state.status === "cancelled" ? Effect.fail(new Stopped("Upload cancelled.")) : Effect.succeed(state.answer),
      ),
    )

  return { start }
})

export type Uploader = Effect.Success<ReturnType<typeof make>>

/** A progress callback that shows at most one toast every `progressInterval`, and every phase change. */
const throttledProgress = (toast: (message: string) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const runFork = Effect.runForkWith(yield* Effect.context<never>())
    let lastAt = 0
    let lastPhase = ""
    return (p: CliProtocol.ProgressParams) => {
      const message = progressMessage(p)
      if (!message) return
      const now = Date.now()
      if (p.phase === lastPhase && now - lastAt < progressInterval) return
      lastAt = now
      lastPhase = p.phase
      runFork(toast(message))
    }
  })

/** How a run ended, as a toast: stopped by the user, interrupted (Traces Code closing), or failed. */
const report = (cause: Cause.Cause<unknown>, toast: (message: string, variant?: Variant) => Effect.Effect<void>) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.void
  const error = Cause.squash(cause)
  if (error instanceof Stopped) return toast(error.message, error.variant)
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof Error && error.name === "AbortError") return toast("Upload cancelled.")
  // The CLI refused to publish without name detection (an older check above missed it): nothing was uploaded.
  if (isNerRequiredError(error)) return toast(error.message, "warning")
  return Effect.logWarning("traces upload failed", { cause }).pipe(
    Effect.andThen(toast(`Couldn't upload the session: ${message}`, "error")),
  )
}
