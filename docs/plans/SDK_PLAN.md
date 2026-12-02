# traces SDK and publishing from Traces Code: plan

Status: implemented (2026-12-01), as one PR with one commit per step in §11. Not published on the site (only
entries in `apps/web/src/lib/docs` are). The plan below is kept as approved; where the code differs, the next section
says how, and the code and package READMEs are the reference.

### Differences as built

- **SDK layout.** `packages/sdk` keeps the CLI's `src/api`, `src/core` and `src/util` folders instead of flattening
  them. The errors stay in `src/api/errors.ts`. The client identity (`ClientIdentity { version, packageName }`,
  `src/identity.ts`) is a required option of `ApiClient` and `createContext`, and `UpgradeRequiredError` builds its
  upgrade text from it.
- **SDK entry.** `createTraces(opts)` returns a `Traces` class with flat methods (`authStatus`, `login`,
  `resolveSession`, `redactionSettings`, `nerStatus`, `redactionContext`, `prepare`, `disclaimerAccepted`,
  `termsToAccept`, `acceptTerms`, `unchangedUpload`, `upload`, …) rather than nested namespaces. The lifted helpers
  are `unchangedUpload` (`core/upload.ts`), `rememberUsername` (`core/auth.ts`), `core/consent.ts` and
  `nerModelStatus` (`core/redaction.ts`). `upload` throws `ConsentRequiredError` until the disclaimer is accepted.
- **Protocol.** `prepare` returns `previous: { traceId, published, uploadedAt, sameContent, … } | null` instead of
  `unchanged`, so the client applies the "unchanged" rule itself (agent-core's `isUnchanged`). `upload` takes no
  `force`; it always uploads the prepared bytes. `sessions.resolve` returns `messageCount` and `updatedAt` instead of
  `lastUpload`. `redaction.status` also returns `available` and `detects`. Requests pipelined right after
  `initialize` wait for it rather than failing. See `packages/cli-protocol/src/index.ts`.
- **CLI.** `runRpcServer({ input, output, handlers, onClose })` is generic; `createRpcMethods({ traces, cliVersion })`
  builds the handlers. Prepared traces expire after 30 minutes. `traces rpc` is `src/commands/rpc.ts`.
- **agent-core.** `TracesCli.connect({ transport, client, logger })` replaces `TracesCliClient.start()`, with one
  generic `request(method, params, { signal, timeoutMs, onProgress, onAuthPrompt })`. `LineTransport` and the
  `LineQueue` helper live in `src/cli/client.ts`. `describe.ts` exports `parseTracesCommand`, `reviewLines`,
  `blockedMessage`, `progressMessage`, `downloadQuestion`, `resultMessage` and `isUnchanged`.
- **Fork.** `upload.ts` exposes `TracesUpload.make(...)` returning `{ start(sessionID, publish) }`. The Terms are a
  separate form shown only when publishing and the account still has Terms to accept, instead of a `when` field on
  the review form (external fields can't take `when`). Progress toasts are throttled to one every 1.5 s or on a phase
  change, inside `upload.ts`; `status.ts` is unchanged. The `/traces` status toast only checks whether the CLI is
  on PATH (it doesn't start it), so it stays instant; it then names `/traces upload` and `/traces publish`, or the
  install command.

## 1. Goal

1. A **traces SDK**: the `traces` CLI's functionality (sign-in, session discovery, local redaction with NER, consent,
   upload/publish, collections) as a headless library with no terminal I/O, which the CLI itself is built on.
2. **Upload and publish from Traces Code** (`/traces upload`, `/traces publish`), carried out by the user's **installed
   and configured** `traces` CLI: its login, its `redact.toml`, its NER models, its upload history, its version.

## 2. Decisions

| Question | Decision | Why |
| --- | --- | --- |
| Where does redaction run for Traces Code uploads? | In the user's installed `traces` CLI, in its own Node process. The fork never redacts, runs NER or talks to the upload API. | Keeps AGENT_PLAN's "the agent never uploads, redacts or runs NER" true. The CLI has the native deps the Bun binary can't carry (onnxruntime-node, @napi-rs/keyring), and redactor fixes ship on the CLI's release cadence, gated by the server's `redact/<v>` check, without a Traces Code release. |
| How does the fork talk to the CLI? | A new `traces rpc` command: JSON-RPC 2.0 over stdio, newline-delimited, one long-lived child process per upload. | One process lets "redact → show report → user confirms → upload the exact bytes reviewed" happen without redacting twice or loading NER twice, and lets the CLI stream progress. The existing `--json` output is one-shot and can't pause for consent. |
| Shape of the SDK | New private workspace package `@traces-host/sdk` (`packages/sdk`), extracted from `packages/cli/src/{api,core}`; the CLI bundles it like the other workspace packages. | Clean boundary, testable without a terminal. No new npm package to release now; publishing it later is only a `private: false` change plus a README. |
| Protocol types | New zero-dependency package `@traces-host/cli-protocol` (types and constants only). | Both sides share it. The CLI uses it for the server, and agent-core bundles it for the client, which has to stay Node-built-ins-only. |
| Client | In `@traces-host/agent-core` (`src/cli/`): a JSON-RPC client over an injected line transport. The overlay supplies the transport by spawning the CLI with OpenCode's `AppProcess` spawner. | agent-core stays runtime-agnostic and unit-testable. `AppProcess`/cross-spawn handles Windows `.cmd` shims and kills the child when the plugin scope closes. |
| Which login does the upload use? | The CLI's own login (keychain, `TRACES_TOKEN`). If the CLI isn't signed in, Traces Code runs the CLI's device login through RPC and shows the link in a form. The agent's API key is **not** passed to the CLI. | Matches "via the configured CLI", and avoids sharing one tool's credential with another. If the two accounts differ, the review form warns that the session won't earn credit. |
| Server for the CLI | The fork passes `--api <TracesCore.apiUrl>`, so both always talk to the same deployment (`TRACES_API_URL` already drives both). | A dev build never uploads to production by accident. |
| CLI not installed | Tell the user how to install it (`npm i -g @traces-host/cli`) and stop. No auto-install. `TRACES_CLI_PATH` overrides the lookup. | Silently installing code from npm from inside the agent is a surprising network and supply-chain action. OpenCode's `Npm` service could do it later if wanted. |
| UI in the fork | Server-side only: the core `Form` service for questions and consent (internal plugins can use it), toasts for progress and results. No TUI plugin and no new patch. | `Form` supports select, boolean and external-link fields with `when` conditions, which covers draft/publish, disclaimer, Terms and CC0. It renders in any client that supports forms. Everything stays in `overlay/`. |
| Consent | Never implied. The disclaimer, Terms and CC0 confirmation are separate explicit form answers. The fork calls `consent.*` RPCs only after the user ticks them. `traces rpc` refuses `upload` until the disclaimer is accepted. | Same guarantees as the CLI's interactive path. `--yes` semantics never apply to RPC. |
| Server changes | None. Uploads use the CLI's existing endpoints, version gate and `sourceKeyHash`. | |

## 3. Current state (what exists today)

- `packages/cli/src/core/*` and `src/api/*` already hold the logic, but it is mixed with terminal concerns:
  `commands/upload.ts` owns the disclaimer, Terms, login prompts, the "unchanged" rule and the concurrency;
  `commands/common.ts#setupRedaction` prompts for NER downloads; `api/errors.ts` hardcodes CLI upgrade text via
  `version.ts`; `util/log.ts` writes to stderr.
- `src/tui/deps.ts` (`TuiDeps`) already adapts the core to a UI through callbacks. It is the model for the SDK surface.
- `packages/agent-core` is vendored into the fork as one ESM file that may import only Node built-ins
  (`tsdown.config.ts`: `onlyImport: []`).
- The fork's `/traces` command (`overlay/.../traces/command.ts`) shows the account and usage, and prints
  `traces upload <root>` in a toast. Command arguments arrive as `invocation.prompt.text`; `execute` blocks the HTTP
  request until it returns and can't return output.
- Bun 1.4.4 (upstream's pin) supports `node:sqlite`, but that doesn't matter here: parsing stays in the CLI.

## 4. Package: `@traces-host/sdk` (`packages/sdk`)

### 4.1 Files moved from `packages/cli/src` (with `git mv`, history kept)

| From (cli) | To (sdk) | Changes |
| --- | --- | --- |
| `api/client.ts`, `api/oauth.ts` | `src/api/` | `clientHeaderValue()` comes from the context's `client` option instead of `version.ts`. |
| `api/errors.ts` | `src/errors.ts` | `CliError` → `TracesError` (keeps `exitCode`); `UpgradeRequiredError` takes `{ clientName, version, upgradeHint }` from the context instead of importing `CLI_VERSION`/`NPM_PACKAGE`. New `ConsentRequiredError`, `BlockedTraceError` moves here. |
| `core/auth.ts`, `credentials.ts`, `collections.ts`, `config.ts`, `context.ts`, `disclaimer.ts`, `display.ts`, `redaction.ts`, `sessions.ts`, `state.ts`, `terms.ts`, `upload.ts` | `src/` (same names) | `context.ts` gains the `client` option. `redaction.ts#loadNer` stays callback-driven (already is). |
| `paths.ts` | `src/paths.ts` | none |
| `util/fs.ts`, `hash.ts`, `pool.ts`, `log.ts` | `src/util/` | `log.ts`: the debug sink is injectable (`setDebugSink`), default stderr. |

What stays in the CLI: `commands/*`, `tui/*`, `program.ts`, `index.ts`, `version.ts`, `util/{prompt,style,format,fuzzy}.ts`.
`format.ts` helpers used by core (`oneLine` in `sessions.ts`) move with it to `sdk/src/util/text.ts`.

### 4.2 Logic lifted out of CLI commands into the SDK

- `isUnchanged(prepared, state, { publish, force })` from `commands/upload.ts` (the `sourceSha256` rule plus "re-upload
  a draft when publishing").
- `consentStatus(ctx, { publish })` returns `{ disclaimerAccepted, terms: null | { version, links } }`, built from
  `ensureDisclaimer`/`ensureTermsForPublish` minus the prompting. `acceptDisclaimer(ctx)` and `acceptTerms(ctx, version)`.
- `resolveRedactionSettings(ctx, { ner, strength })` and `nerStatus(...)`: the non-prompting half of
  `setupRedaction` and `TuiDeps.nerReadiness`. `setupRedaction` in the CLI becomes a thin prompt wrapper around it.
- `fetchIdentity(ctx)`: `GET /me` plus caching `githubUsername` in state (now duplicated in `common.ts` and `tui/deps.ts`).

### 4.3 Public entry (`src/index.ts`)

```ts
export function createTraces(opts: TracesOptions): Traces
interface TracesOptions extends ContextOptions {
  client: { name: string; version: string; upgradeHint: string } // header + upgrade text
}
interface Traces {
  readonly context: TracesContext            // paths, apiBase, state, client, auth (escape hatch for the CLI)
  auth: { status(); whoami(); login(onPrompt, signal?); logout() }
  sessions: { discover(opts); resolve(input, opts); summarize(ref); state(ref) }
  redaction: { settings(overrides); nerStatus(strength); downloadModels(strength, onProgress, signal?);
               context(settings): Promise<RedactionContext>; prepare(ref, rctx, { title }) }
  consent: { status({ publish }); acceptDisclaimer(); acceptTerms(version) }
  uploads: { isUnchanged(p, { publish, force }); upload(p, { publish, collectionId, onProgress, signal }) }
  collections: { listWritable(); resolveWritable(input); add(id, traceIds) }
}
```

All the existing function exports stay available too (the CLI's commands and TUI keep using them directly).

`package.json`: `private: true`, `exports: { ".": "./src/index.ts" }`, deps `@traces-host/{format,parsers,redact,
api-contract}`, `zod`, `smol-toml`; `optionalDependencies` and peer behavior for `@traces-host/redact-ner`,
`@napi-rs/keyring` unchanged (lazy imports). The CLI's `tsdown.config.ts` already bundles `@traces-host/*`; the
`neverBundle` list is unchanged.

## 5. Package: `@traces-host/cli-protocol` (`packages/cli-protocol`)

Types and constants only, no runtime deps. `PROTOCOL_VERSION = 1`. JSON-RPC 2.0 envelopes; one JSON object per line
on stdout; stdin carries requests; stderr is free-form diagnostics (never parsed).

| Method | Params → Result | Notifications while running |
| --- | --- | --- |
| `initialize` | `{ protocolVersion, client: { name, version } }` → `{ protocolVersion, cliVersion, redactorVersion, apiOrigin }` | |
| `auth.status` | `{}` → `{ loggedIn, kind, username \| null }` (username null when offline) | |
| `auth.login` | `{}` → `{ username }` | `auth.prompt { userCode, url, expiresAt }` |
| `sessions.resolve` | `{ session, agent? }` → `{ agent, sessionId, title, project, state, lastUpload: { traceId, published } \| null }` (display-redacted) | |
| `redaction.status` | `{ strength?, ner? }` → `{ strength, nerEnabled, declined, models: [{ name, approxMb, cached }] }` | |
| `redaction.download` | `{ strength? }` → `{ status }` | `$/progress { phase: "download", done, total }` |
| `prepare` | `{ session, agent?, strength?, ner?, title? }` → `{ prepareId, sessionKey, title, stats, counts, riskFlags, blocked, findings, nerBackend, warnings, unchanged: { traceId, published } \| null }` | `$/progress { phase: "parse" \| "redact" }` |
| `consent.status` | `{ publish }` → `{ disclaimerAccepted, disclaimerText, terms: null \| { version, links } }` | |
| `consent.acceptDisclaimer` | `{}` → `{}` | |
| `consent.acceptTerms` | `{ version }` → `{}` | |
| `upload` | `{ prepareId, publish, collection?, force? }` → `UploadResult & { collectionRef }` | `$/progress { phase, fraction, bytesSent?, bytesTotal? }` |
| `release` | `{ prepareId }` → `{}` | |
| `shutdown` | `{}` → `{}` (process exits 0) | |
| `$/cancel` (notification) | `{ id }`, which aborts that request's `AbortSignal` | |

Errors: JSON-RPC `error.data = { name, code, exitCode, details? }`, with `name` one of `NotLoggedInError`,
`UnauthorizedError`, `UpgradeRequiredError`, `TermsRequiredError`, `ConsentRequiredError`, `BlockedTraceError`,
`NetworkError`, `ApiRequestError`, `TracesError`, `ProtocolError`. Only `findings` previews (already redacted and
truncated by the redactor) cross the pipe; trace content never does.

## 6. CLI changes (`packages/cli`)

- `src/rpc/server.ts` (new): `runRpcServer(traces, { input, output, signal })`. Line reader with a 1 MiB line cap,
  dispatch table, per-request `AbortController`, prepared traces kept in a `Map<prepareId, PreparedTrace>` (released
  on `release`, `shutdown`, stdin EOF, or after 30 min idle). Upload requires `disclaimerAcceptedAt`; publishing
  relies on the server's 403 `terms_required` plus the client's explicit `consent.acceptTerms`. NER never downloads
  except through `redaction.download`.
- `src/rpc/methods.ts` (new): the handlers above, each a thin call into the SDK.
- `program.ts`: `traces rpc` (description: "Machine interface for editors and agents (JSON-RPC over stdio)"), takes
  global `--api`/`--debug`. While it runs, debug output is routed to stderr and stdout is reserved for the protocol.
- `index.ts`: with `rpc`, SIGINT/SIGTERM shut down cleanly instead of printing.
- Every import of moved modules switches to `@traces-host/sdk`. `commands/upload.ts`, `common.ts` and
  `tui/deps.ts` use the lifted SDK functions (§4.2). The CLI's behavior and output are otherwise unchanged.
- `package.json`: devDependencies gain `@traces-host/sdk` and `@traces-host/cli-protocol`; version **0.3.0**.

## 7. agent-core changes (`packages/agent-core`)

- `src/cli/transport.ts`: `interface LineTransport { send(line: string): void; lines: AsyncIterable<string>;
  close(): Promise<void> }`.
- `src/cli/client.ts`: `TracesCliClient`: `start()` (initialize plus a protocol check; an older CLI gives
  `CliOutdatedError` with the update command), typed methods per §5, notification listeners per request,
  `cancel(id)`, request timeouts (none for `upload`/`prepare`/`download`; 30 s otherwise), and it fails every
  pending request when the transport ends (`CliExitedError` with the last stderr lines).
- `src/cli/describe.ts`: pure text helpers the overlay renders: `reportLines(prepareResult)`,
  `blockedLines`, `resultLine(uploadResult)`, `parseTracesArgs(text) → { action: "status" | "upload" | "publish" }`.
- `src/index.ts` exports them. `package.json` depends on `@traces-host/cli-protocol`. The bundle still imports
  nothing at runtime (the existing `onlyImport: []` enforces it).

## 8. Fork changes (`apps/agent/overlay/packages/core/src/plugin/traces/`): overlay only, no new patch

- `cli.ts` (new): `locate()` resolves `TRACES_CLI_PATH`, then `which("traces")` (core `util/which.ts`). `open(scope)`
  spawns `traces rpc --api <TracesCore.apiUrl>` with the `AppProcess` spawner (`extendEnv: true`, cwd = session
  directory), adapts stdout/stdin to `LineTransport`, and keeps the last 20 stderr lines for errors. The child dies
  with the scope.
- `upload.ts` (new): `TracesUpload.run({ sessionID, publish })`, an Effect forked into the plugin's scope so the
  command returns at once. Only one run per root session at a time; a second request gets an info toast. The flow:
  1. Find the CLI. If it's missing, toast "Install the traces CLI: `npm i -g @traces-host/cli`" and stop. Then
     `initialize` (an outdated CLI gets an update toast).
  2. `auth.status`. If signed out, open a form with the device link (`external` field) and the code, and wait on
     `auth.login`. Compare the CLI account with `core.auth.whoami()` and remember any mismatch for step 5.
  3. `redaction.status`. If the strength's models aren't downloaded and weren't declined, a form asks to download
     (size shown). Progress shows as toasts (throttled to one every 2 s).
  4. `prepare` for the **root** session (`SessionRoots`). If `Session.Service.active` holds the root or any
     descendant, the review form notes "uploads as of the last finished step".
  5. If blocked, show an error toast with the findings and stop. If unchanged and not publishing, show an info toast
     with the existing link and stop.
  6. Review form (`Form.ask`, sessionID = the invoking session). `metadata.message` holds the title, redaction
     counts, risk flags, the NER backend and the account-mismatch warning. Fields:
     - `mode`: select Draft / Publish (default from the subcommand).
     - `disclaimer`: boolean, required, shown only if not yet accepted. `metadata.message` carries the disclaimer text.
     - `terms`: external links (Terms, Disclaimer, Privacy), `when mode = publish` and only if not yet accepted.
     - `cc0`: boolean "Publish publicly under CC0-1.0", `when mode = publish`, must be true.

     Cancelling the form, or a false answer to a required field, stops the run with an "Upload cancelled" toast.
  7. Call `consent.acceptDisclaimer` and `consent.acceptTerms` only for the answers the user gave, then `upload` with
     progress toasts.
  8. Final toast (30 s) with the draft or published link, then `release` and `shutdown`.
- `command.ts`: parses `invocation.prompt.text` with `parseTracesArgs`. `/traces` keeps the status toast and adds
  the CLI line (found + version + signed-in account, or how to install it). `/traces upload` and `/traces publish`
  start `TracesUpload.run`. The description becomes "traces.host account and usage; `upload` or `publish` this
  session".
- `plugin.ts`: requirements gain `Form.Service` and `AppProcess.Service` (both are in the internal plugin
  requirements). It captures the plugin `Scope` for forked runs.
- `status.ts`: a `toastThrottled` helper for progress.

## 9. Docs and site wording

- `docs/CLI.md`: a short "Using traces from other tools (`traces rpc`)" section pointing at the protocol package. The
  Traces Code bullet changes from "never uploads anything itself" to "uploads only when you run `/traces upload`
  or `/traces publish`, which runs this CLI".
- `docs/TRACES_CODE.md`: rewrite "Sharing a session" around `/traces upload|publish` (needs the CLI installed and
  signed in, ideally to the same account). Keep the manual `traces upload <id>` path. Adjust the "No telemetry
  added" bullet.
- `apps/agent/README.md`: the TracesPlugin table gains `cli.ts`, `upload.ts` and the new `/traces` behavior.
  "Sessions and the traces CLI" mentions RPC.
- `docs/AGENT_PLAN.md`: amend the "No auto-sync" note: still no automatic upload, and uploads go through the CLI on
  explicit command.
- `apps/web/src/app/privacy/page.tsx` (lines ~140 and ~720), `terms/page.tsx` (~391) and `code/page.tsx` (~88):
  editorial rewording to "Traces Code doesn't upload your sessions by itself; when you ask it to, it runs your
  installed traces CLI, which redacts locally and uploads…". The substance is unchanged, so `TERMS_VERSION` is not
  bumped (per `packages/core-server/src/legal.ts`). Only the "Last updated" dates change.
- `packages/sdk/README.md`, `packages/cli-protocol/README.md`.

## 10. Tests (all in-memory)

- `packages/sdk/test`: move `auth`, `credentials`, `config`, `sessions`, `terms`, `upload`, `ner` tests from the
  CLI, plus new `isUnchanged`, `consentStatus` and `nerStatus` tests.
- `packages/cli/test`: `commands`, `program`, `tui` and `version` stay. New `rpc.test.ts` drives `runRpcServer`
  over `PassThrough` streams with the fake fetch, keyring and fixture sessions: the handshake, prepare→upload,
  upload refused without the disclaimer, cancel, the error mapping, stdout carrying only protocol lines, and
  release on EOF.
- `packages/agent-core/test/cli.test.ts`: the client against a fake `LineTransport` (correlation, notifications,
  timeouts, the protocol mismatch → `CliOutdatedError`, child exit failing pending requests) and `describe.ts` /
  `parseTracesArgs`.
- Fork: `node apps/agent/scripts/check.mjs` (typecheck and lint of the overlay in the prepared tree). No browser,
  binary or end-to-end runs.

## 11. Order of work (one commit each, every step green on its own)

1. Extract `@traces-host/sdk` (a pure refactor; CLI behavior and output identical).
2. `@traces-host/cli-protocol` and `traces rpc` (CLI 0.3.0).
3. The agent-core client and helpers.
4. The overlay (`/traces upload|publish`).
5. Docs and site wording.

## 12. Risks and open items

- **`node` must be on PATH** for the CLI's shebang. A TUI started from a shell has it; we report spawn failures with
  the CLI's stderr. Node < 22.13 can't read Traces Code's database: the `prepare` error says so.
- **Two accounts.** If the CLI is signed in to a different account, uploads work but earn no credit. We warn and
  don't block.
- **Older CLI installed.** The protocol check says to update. There's no fallback to parsing `--json`.
- **Credit estimate** isn't shown in the fork's review form (the website's publish dialog shows it). Possible
  follow-up: `GET` the estimate after upload and include it in the final toast.
- **Publishing the SDK to npm** is out of scope; the package is built so it can be.
