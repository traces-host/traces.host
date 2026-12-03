# Beta readiness: fixes from the 2026-12-02 production audit

> Status: **IN PROGRESS (Phase 1 implemented; Phases 2 and 3 open).** Approved 2026-12-02. Phase 1
> merged in PR #56; the follow-up audit's fixes, including Phase 2 items it promoted (such as W8),
> are tracked in [PRODUCTION_READINESS_PLAN.md](PRODUCTION_READINESS_PLAN.md), merged and released
> 2026-12-03. Written from a read-only audit of commit `8c6bc60`
> (lint, typecheck, all tests, `pnpm audit` and the worker/gateway/CLI builds pass). File and line
> references come from that commit; re-check each one before editing.
>
> The owner approved the plan on 2026-12-02 and chose the agent and release workflow in
> [A1](#a1-agentsmd-and-the-release-flow). Choices are recorded in [§ Decisions](#decisions);
> business values (spend caps, limits, retention, vendors, contacts) are settings the owner fills
> in, and the plan doesn't pick them. Items marked **OWNER** are done in a dashboard or outside
> the repo.

## Contents

- [Why](#why)
- [Overview](#overview)
- [Phase 0: owner actions, before any code](#phase-0-owner-actions-before-any-code)
- [Phase 1: blockers for inviting beta users](#phase-1-blockers-for-inviting-beta-users)
- [Phase 2: early beta](#phase-2-early-beta)
- [Phase 3: later](#phase-3-later)
- [Migrations](#migrations)
- [Releases and version gates](#releases-and-version-gates)
- [Decisions](#decisions)
- [Open facts to confirm](#open-facts-to-confirm)

## Why

The code is solid where it matters most for a first look: no authorization holes, drafts stay
private everywhere, uploads are checksummed, provider keys are sealed, CSP is strict. What isn't
ready falls into four groups:

1. **Money.** The gateway forwards the client's request body to Anthropic unfiltered and
   under-bills interrupted streams, with no global spend cap.
2. **Recovery.** Production's bucket was lost on 2026-11-29/12-01 and nothing in the repo backs
   up the database or the bucket, or detects such a loss.
3. **Irrevocable leaks.** Published traces are CC0 and permanent. A few redaction paths skip
   values (object keys, numbers, spoofed placeholders) or skip name detection on `--publish --yes`.
4. **Availability.** One large trace can exhaust the web process's memory through an anonymous
   endpoint, and no database query has a timeout.

## Overview

IDs: **A** agent workflow, **G** gateway, **W** web, **C** core-server/worker, **R** CLI/redaction,
**I** infra/ops/legal. Effort: S ≤ half a day, M 1–2 days, L 3+ days.

| Phase | Items | Effort |
|---|---|---|
| 0 (owner) | Backups on, secrets escrow, branch protection, keep inference off, find what deleted the bucket, read the window limits | hours |
| 1 (blockers) | A1 · I4 I12 I13 I14 · C7 I3(+W9) C15(+I15, I9 restart) · C1-timeouts C6/I2 · I1 · G1 G2(+G11) G6 G3 · W1 W2-reads · W3 W5 W6 · I5(+R13 G13) · R1–R12 R14 R15 · I8 | ~3–4 weeks |
| 2 (early beta) | G4 G5 G7 · W2-writes W7 W8 · C1-search C2 C3 C4 C5 C9 C10 C13 C14 · I6 I7 I11 | ~2–3 weeks |
| 3 (later) | G8 G9 G10 G12 · W4 W1-pending-page · C8 C11 C12 · I9-replicas I10 · online migrations | as needed |

Order inside Phase 1 (each line can be its own PR; later lines assume earlier ones):

1. **A1:** `AGENTS.md`, the PR template and changelogs, so every later PR follows the same rules.
2. **I4, I12, I13, I14:** CI builds what Railway builds, and Railway waits for CI.
3. **C7:** scrub SQL parameters from logged errors (before an error tracker can ship them off-box).
4. **I3 + W9, C15 + I15, I9 restart policy:** error tracking, readiness, worker health.
5. **C1 timeouts, C6/I2 migration safety.**
6. **I1:** off-site backups, runbook, apply guard.
7. **G1, G2 + G11, G6**, then **G3** (needs a migration). Inference stays switched off until G3 ships.
8. **W1, W2 (anonymous reads)**, then **W3, W5, W6**.
9. **I5:** release PRs and CI publishing (A1's release flow), before the first release it carries.
10. **R-series** as one CLI release (`redact@0.3.0`) through the new flow, then raise the minimum
    versions.
11. **I8:** private legal contact and DMCA agent. Deferred by the owner (2026-12-02); not part of
    this round.

---

## Phase 0: owner actions, before any code

None of these change the repo.

1. **Turn on Postgres backups** for production (Railway → Postgres → Backups). Railway offers
   volume backup schedules (daily/weekly/monthly) and point-in-time recovery (pgBackRest to a
   Railway bucket, about 4 weeks of history); turn on whichever combination you want. The IaC
   file cannot express either (`backupSchedules` exists only on
   `volumeAttachments`, and the Postgres volume isn't modelled), so this stays a dashboard setting
   and is recorded in `docs/RUNBOOK.md` (I1).
2. **Escrow secrets.** Store `SECRETS_ENCRYPTION_KEY`, `AGENT_TOKEN_SECRET`, the Clerk keys and
   `GITHUB_TOKEN` for each environment in a password manager with emergency access, plus an
   offline copy. A database restore can't open sealed provider keys or manual redactions without
   `SECRETS_ENCRYPTION_KEY`.
3. **Branch protection on `main`:** require a PR and a green CI run; no direct pushes
   (`8c6bc60` went straight to main). Enable Dependabot alerts.
4. **Find what deleted the bucket.** Every committed `railway.ts` since `3ddc7c3` declared
   `bucket("Bucket")`, so it wasn't a committed removal. Check the project's activity log for
   2026-11-29. Candidates: a dashboard delete, a `railway config apply` run from a worktree with an
   uncommitted edit (the file owns the whole environment), or something on Railway's side. The
   answer decides how strict the apply guard in I1 needs to be.
5. **Keep inference switched off** (`/admin` → Inference → Enabled) until G1, G2 and G3 have
   shipped. If it is already on, set the default 5-hour and weekly limits now: unset means
   unlimited. Production's credit-earning settings are known (2026-12-02 screenshot of the Traces
   Code page): earn $0.05 per 1M uncached input and $0.75 per 1M output tokens, at most $2.00 per
   published session and $20.00 per 7 days, and no new credit once the balance reaches $50.00.
   The 5-hour and weekly **usage** limits weren't shown; read them in `/admin` → Inference →
   Settings.
6. **Check the npm `latest` of `@traces-host/cli`** and the redactor version it reports, before
   raising `MIN_REDACTOR_VERSION` (R5).

---

## Phase 1: blockers for inviting beta users

### A1. AGENTS.md and the release flow

(M) Most work on this repo is done by coding agents (Claude Code, Codex and others) in T3 Code
worktrees on `t3/*` branches. The rules they follow live in the owner's personal settings, not in
the repo, so every agent starts without them. Two recent slips show the cost: the agent version
bump `8c6bc60` went straight to `main`, and the redactor reports `redact@0.2.0` while
`packages/redact/package.json` still says `0.1.0`.

**Now:**
- There is no `AGENTS.md`, `CLAUDE.md`, PR template, `CONTRIBUTING.md` or changelog.
- `@traces-host/cli` is at 0.3.0 and `@traces-host/code` at 0.1.1.
  - Both are released from a laptop by `release.mjs`. The CLI script prints the git commit and
    tag commands and never runs them.
- `MIN_CLI_VERSION`, `MIN_REDACTOR_VERSION` and `MIN_AGENT_VERSION` in `.railway/railway.ts` are
  raised by hand. Nothing checks them against the versions in the repo.
- Private workspace packages all sit at 0.1.0 and are never published.

**Owner's choices (2026-12-02):**
- Releases go through a release PR and are published from CI.
- Agents open PRs and only the owner merges.
- A plan file is required for big work.
- Agents ask before any production access, read-only included.

**Change, files:**
- New `AGENTS.md` at the root: the single source of rules for every agent (contents below).
- New `CLAUDE.md` containing only `@AGENTS.md`, so Claude Code loads the same file. Other agents
  read `AGENTS.md` directly.
- New `.github/pull_request_template.md` with these sections:
  - what and why;
  - plan link, if any;
  - risk;
  - migrations (additive? `-- contract:`?);
  - deploy notes (which services redeploy through their watch paths, variables to set, order);
  - version impact (none / changelog entry / redaction output changed);
  - checks run.
- New changelogs, each with an `## Unreleased` section, seeded from the merged PRs since each
  package's last release:
  - `packages/cli/CHANGELOG.md`
  - `apps/agent/CHANGELOG.md`
- New test `packages/redact/test/util.test.ts` (shared with R5): `REDACTOR_VERSION` matches
  `packages/redact/package.json`. The CLI already has `test/version.test.ts`.
- [check-railway] (I4) gains three checks. `scripts/check-railway.ts` is created in I4, the next
  PR, so the checks land there:
  - `MIN_CLI_VERSION` ≤ the CLI version in the repo;
  - `MIN_REDACTOR_VERSION` ≤ `REDACTOR_VERSION`;
  - `MIN_AGENT_VERSION` ≤ the agent version.

  A minimum can never point at a version the repo hasn't reached. That the version is on npm is
  checked by hand in the release flow.

**`AGENTS.md` contents.** Short, imperative, and linking to existing docs rather than repeating
them.

1. **Map:** one paragraph and a link to the README's layout table. Which packages are published,
   which apps deploy, and where the docs are.
2. **Commands:**
   - `pnpm install`, `pnpm lint`, `pnpm typecheck`, `pnpm test`.
   - `pnpm test:perf` after any redaction change.
   - The build commands Railway runs.
   - Tests run in memory (PGlite, in-memory S3 and queue). Don't start Docker, browsers or
     external services unless the task asks for it.
3. **Git and PRs:**
   - One task per worktree, on a branch from `origin/main` named `t3/<short-slug>`.
   - Commit messages are imperative and sentence-case, matching the history ("Add …", "Fix …").
   - Before opening a PR, run lint, typecheck and test, and fill in the template.
   - **Never push to `main`, never merge a PR, never push tags, never force-push a branch someone
     else is using.** The owner merges.
   - Rebase onto `main` before asking for review if `main` moved. Never use bare `git stash`; the
     stash is shared across worktrees.
4. **Plans:**
   - Write `docs/plans/<NAME>.md` before code when work:
     - spans several PRs;
     - adds a migration;
     - touches `.railway/railway.ts`, the redaction pipeline, gateway billing, auth, or the Terms
       and Privacy pages.
   - Get approval, then link the plan from each PR. Update its status line as phases land
     (`PROPOSED` → `APPROVED` → `IN PROGRESS (phase n)` → `IMPLEMENTED`).
   - Small fixes explain themselves in the PR description.
   - Plans are otherwise archival. Code comments cite them as `docs/plans/<NAME>.md §n`.
5. **Versions and releases:** the flow below.
6. **Database:**
   - Generate migrations with `db:generate`; never edit one that has been merged.
   - Migrations only add things. Destructive changes ship a release later, marked
     `-- contract: <reason>` (C6).
   - When `main` gains a migration first, rebase and regenerate yours so the journal stays in
     order.
7. **Redaction** (published traces are permanent and public):
   - Every detector change adds recall plants and false-positive cases to the corpus suites.
   - Run `test:perf`.
   - Bump `REDACTOR_VERSION` when output changes.
   - Never weaken or remove a rule without the owner's approval.
8. **Docs and legal:**
   - A behaviour change updates the matching public doc. New public pages go in
     `apps/web/src/lib/docs.ts`.
   - A change to what data is collected, stored, shared or kept updates the Privacy page, the
     Terms if affected, and `LEGAL_LAST_UPDATED` in the same PR.
9. **Production and secrets:**
   - Ask the owner before **any** access to production or staging, read-only included, and wait
     for a yes each time. This covers:
     - the Railway CLI and MCP (logs, status, variables, `config plan` and `apply`, `railway ssh`);
     - the database and bucket;
     - the Clerk dashboard;
     - `npm publish`, and pushing tags.
   - Never print, log or commit a secret. Set them with `railway variable set --stdin`.
   - Apply Railway config only through `scripts/railway-apply.mjs` (I1), and only after the owner
     says so.
10. **Several agents at once:**
    - Keep PRs small and single-purpose so migration numbers and the journal rarely collide.
    - Don't edit files another open PR is rewriting without saying so in the PR.
    - A finding outside the task goes in the PR description as a follow-up, not into the diff.

**Release flow for `@traces-host/cli` and `@traces-host/code`.** I5 builds this. Server apps
aren't versioned: merging to `main` deploys them, and the PR is their release note.

1. **Feature PRs never bump versions.** A user-visible change adds a line under `## Unreleased`
   in that package's changelog.
   - If redaction output changes, the PR also bumps `REDACTOR_VERSION` (and
     `packages/redact/package.json` with it). That version describes output, not a release.
   - Before 1.0: patch for fixes, minor for features or breaking changes.
2. **Release PR.** When the owner asks for a release, an agent:
   - runs `pnpm --filter @traces-host/cli release prepare <patch|minor|x.y.z>`, a new mode of
     `release.mjs`, on a branch `t3/release-cli-<version>`. It:
     - bumps `package.json` and `src/version.ts`;
     - moves `Unreleased` into a dated `## <version>` section;
     - runs lint, typecheck, test, build and the tarball checks with `npm publish --dry-run`.
       Nothing is published.
   - opens the PR. The description lists:
     - the changelog section;
     - the redactor version it ships;
     - whether minimum versions should follow.

   Traces Code works the same way with `@traces-host/agent`.
3. **Owner merges.** On a push to `main` that changes a published package's version, the release
   workflow (`release-cli.yml`, `release-agent.yml`) does the following:
   - checks the version isn't already on npm;
   - pauses on the protected `release` environment until the owner approves it in GitHub;
   - publishes with provenance through npm trusted publishing;
   - tags `cli-v<version>` or `code-v<version>`;
   - creates a GitHub release from the changelog section.

   Merging and approving are the owner's two clicks. No agent publishes or tags. The workflow
   also has a manual run with `--dry-run`.

   This differs from "push a tag to publish". Deriving the tag from the merged version means a
   tag can't point at the wrong commit, and agents never need to push one.
4. **Minimum versions follow.** After npm's `latest` shows the release (the owner confirms, or
   allows the agent to check), an agent opens a PR raising `MIN_*` in `.railway/railway.ts`.
   - Raise a minimum only when older clients are unsafe (a redaction leak fix) or incompatible
     (a protocol change). Never raise one above npm's `latest`.
   - The owner merges and runs `scripts/railway-apply.mjs`.
5. **Laptop releases** stay possible for emergencies with `release.mjs --local-publish`, which
   commits, tags and pushes atomically itself (I5).
6. **Upstream OpenCode updates** (`apps/agent/scripts/update-upstream.mjs`) are their own PR,
   never mixed with features.

**Tests:**
- the redactor version test;
- the [check-railway] minimum-version checks;
- a `release.mjs prepare` unit test for the changelog move, on a fixture changelog.

**Owner, once:** branch protection (Phase 0); the `release` environment with the owner as
required reviewer; npm trusted publishers (I5).

### CI and deploy gating

**I4. Railway deploys without waiting for CI; CI never builds.** (S)
- Now: `github(REPO, { branch: "main" })` at `.railway/railway.ts:69,103,120` has no
  `checkSuites`, though railway 3.17.0 supports it. `.github/workflows/ci.yml` runs lint,
  typecheck, test and perf, no build. The first production crash (`07a7a0b`, `MODULE_NOT_FOUND`)
  was a `dist/index.mjs` vs `dist/index.js` mismatch, so a build alone would not have caught it:
  CI must also check the start commands' entry files exist.
- Change:
  - `checkSuites: true` on every `github()` source (three now, four with I1's backup service).
  - New `build` job in `ci.yml` that runs exactly the Railway build commands
    (`pnpm --filter @traces-host/{web,worker,gateway} build`) with dummy env:
    `APP_URL=http://localhost:3000`,
    `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk`,
    `CLERK_SECRET_KEY=sk_test_dummy`. Then `test -f` and `node --check` on
    `apps/web/.next/standalone/apps/web/server.js`, `apps/worker/dist/index.js`,
    `apps/gateway/dist/index.js`.
  - New `scripts/check-railway.ts`: imports `.railway/railway.ts`, evaluates it with
    `createRailwayContext({ environment: "production" | "staging" })` and asserts on the compiled
    service configs (checkSuites everywhere, healthchecks, restart policy, no literal secrets,
    the start commands point at files the build produces). Runs in CI with plain `node`. Later
    items reference it as **[check-railway]**.
  - `pnpm audit --prod --audit-level=high` step.
  - `.github/dependabot.yml` (npm + github-actions, weekly, grouped, ignore `apps/agent/.upstream`),
    `.github/CODEOWNERS`, and actions pinned by SHA.
- Verify: the PR's own CI run. **OWNER:** `railway config plan` should show only
  `source.checkSuites` changing on three services.
- Note: from then on a red `main` blocks deploys, which is the point.

**I12. CLI third-party notices incomplete.** (S) `packages/cli/THIRD_PARTY_NOTICES.md:3-6` omits
the bundled `sdk`, `cli-protocol` and `agent-protocol`. List all bundled workspace packages and
check that `sdk`'s npm dependencies are covered.

**I13. Watch paths.** (S) Add `/tsconfig.base.json` to `SHARED_WATCH` (all three apps extend it).
`/turbo.json` isn't used by the `pnpm --filter` build commands; leave it out.

**I14. Caret ranges.** (S) Pin `@types/react-dom` (`apps/web/package.json:20`) to `19.3.0` and
`@types/yazl` (core-server) to `3.3.1`, the locked versions. Only the lockfile specifiers change.

### Observability and health

**C7. SQL parameters (trace text, including drafts) in logs.** (S) Ship before I3.
- Now: drizzle 0.45's `DrizzleQueryError` puts `params:` in its message and on `.params`. The
  shared pino factory (`packages/core-server/src/logger.ts:5-16`) only redacts one level deep, and
  every service logs `{ err }`.
- Change: pino `serializers: { err, error, cause }` built on `pino.stdSerializers.err` that walk
  the `cause` chain, delete `params`/`parameters`, cut the message at `\nparams:`, truncate `query`
  to 2 KB and keep `cause.code`. Export `safeError(err)` and use it where `apps/worker/src/index.ts`
  and `scripts/migrate.ts` print errors with `console.error`.
- Tests: a failing query with a secret parameter in `packages/core-server/test/infra.test.ts`
  (or `revisions.test.ts`, which already captures pino output at `:458`); the secret must not
  appear.

**I3 (+ W9). No error tracking, alerting, readiness check or request IDs.** (L)

Owner decision (2026-12-02): an error tracker built in-house as its own service on its own
domain, visible to admins only, signing in through traces.host as an OAuth server, with its own
Postgres and webhook alerts.

- Now: no error tracking anywhere; no `instrumentation.ts`. Web's `route()` wrapper swallows
  errors into `console.error` (`apps/web/src/server/http.ts:37`, `pages.ts:26` and ~10 other
  sites). `/api/health` is config-only by design. No request IDs.
- **New app `apps/errors`** (`@traces-host/errors`, private), the same shape as the gateway:
  Node 24 `node:http` server, TypeScript bundled by `tsdown`, pino logging, vitest with PGlite.
  Pages are server-rendered HTML (no client framework), with a strict CSP of its own.
  - Own database: Drizzle schema and migrations in `apps/errors/drizzle`, run by
    `apps/errors/scripts/migrate.ts` as the service's `preDeploy`. Tables:
    - `issues`: id, fingerprint (unique), service, type, title, culprit (top in-app frame),
      status (`unresolved` | `resolved` | `ignored`), first_seen, last_seen, event_count,
      last_release, resolved_at, resolved_in_release.
    - `events`: id, issue_id, received_at, service, environment, release, level, message,
      exception (jsonb: type, message, stack frames, cause chain), context (jsonb: reqId,
      method, path, job, tags). Index on (issue_id, received_at desc).
    - `alerts_sent`: issue_id, kind, sent_at (so an alert fires once per new issue or regression).
  - **Ingest** `POST /api/ingest`: `Authorization: Bearer <key>`, keys from
    `ERRORS_INGEST_KEYS` (`service:key,…`; the key decides the service, not the body). Body is a
    batch of events, capped in size; validated with zod; unknown fields dropped. Messages,
    stacks and context are scrubbed again on arrival (the same rules as C7). Fingerprint =
    sha256 of service, exception type and the top in-app frames (function and file, without
    line numbers), falling back to the message with numbers, hex and ids replaced. A per-key
    token bucket protects the database; excess events are counted and dropped, not queued.
  - **Grouping and states:** a new fingerprint creates an issue; an event on a resolved issue
    reopens it (a regression); ignored issues keep counting without alerting.
  - **UI** (admins only): issue list (filter by status, service, environment, release; sort by
    last seen or count), issue detail (stack, cause chain, context, recent events, counts by
    release), resolve / ignore / reopen. Mutations are same-origin POST forms with a CSRF token.
  - **Alerts:** `ERRORS_ALERT_WEBHOOK_URL` (Discord/Slack-style webhook). Posted for a new issue
    and for a regression, with the title, service, release and a link. Unset means no alerts.
  - **Retention:** a timer deletes events older than `ERRORS_EVENT_RETENTION_DAYS` and issues
    with no events left. Unset means nothing is deleted (an owner value).
  - `GET /healthz` for Railway (process up, database answers).
- **Sign-in: traces.host as an OAuth 2.0 server** (authorization code + PKCE S256, one
  registered confidential client).
  - Web: `GET /oauth/authorize` (a page, needs a Clerk session) checks `client_id` and an exact
    `redirect_uri` match against `ERRORS_OAUTH_CLIENT_ID` / `ERRORS_OAUTH_REDIRECT_URI`,
    requires `state` and a `code_challenge`, and refuses anyone whose `effectiveRole` isn't
    `admin`. It redirects with a short-lived code: an HMAC-signed payload (user id,
    code challenge, redirect URI, expiry ~60 s, random id) under `ERRORS_OAUTH_CLIENT_SECRET`,
    so no table is needed. `POST /oauth/token` checks the client secret, signature, expiry,
    redirect URI and PKCE verifier, re-reads the user and re-checks the admin role, refuses a
    code id it has already seen (in-process), and returns the user's id, username and avatar.
    With the env unset, both routes return 404.
  - Tracker: `/login` creates `state` and the PKCE verifier in a short signed cookie and
    redirects to `TRACES_URL/oauth/authorize`; `/oauth/callback` exchanges the code
    server-to-server and sets a signed, `HttpOnly`, `Secure`, `SameSite=Lax` session cookie
    (`ERRORS_SESSION_SECRET`) with a lifetime from env. Expiry sends the admin through sign-in
    again, which re-checks the role.
- **Reporting from the apps:** a reporter in `packages/core-server/src/errors/` (shared by web,
  worker and gateway): builds events from errors (cause chain, stack frames, C7 scrubbing),
  batches them, posts with a timeout, never throws, drops on failure, and is a no-op when
  `ERRORS_INGEST_URL` is unset. Each service reports its release (`RAILWAY_GIT_COMMIT_SHA`) and
  environment (`RAILWAY_ENVIRONMENT_NAME`). Server-to-server ingest uses Railway private
  networking.
- Change, web:
  - `src/server/logger.ts`: a `webLogger()` pino singleton from `createLogger({ name: "web" })`;
    `context.ts` `build()` reuses it.
  - `src/server/error-sink.ts` holds the reporter; `reportError(err, ctx)` logs with pino and
    reports. Called from `errorResponse` (with method and path from `route()`), `actionError`,
    and every remaining `console.error` site.
  - `src/instrumentation.ts` (`register()` on the Node runtime, `onRequestError` for pages, RSC
    and actions → `reportError`). No double reports: route handlers return 500s, they don't throw.
  - Browser errors: a small client component in the root layout catches `error` and
    `unhandledrejection` and posts to a same-origin `POST /api/errors/client` (local IP limit,
    size cap), which forwards them as service `web-client`. The CSP doesn't change and no key
    reaches the page.
  - Request IDs: `proxy.ts` sets `x-request-id` (reusing a valid incoming one) on request and
    response; loggers take `child({ reqId })` and events carry it.
- Change, worker and gateway: the reporter initialised first in each `index.ts`; capture
  `pg-boss` `error` events, final job failures (tagged with the job name) and `main().catch`.
  `createLogger` gets an optional hook so `error`/`fatal` logs are reported.
- Readiness: new `GET /api/health/ready` runs `select 1` and `BlobStore.ping()` (new, HeadBucket
  in `S3BlobStore`, trivial in the memory store), 2 s timeout each, result cached 10 s. Not the
  Railway healthcheck (a DB blip must not fail deploys or restart web).
- Bucket canary: worker schedule `ops.canary` every 10 min: HeadBucket plus a read of a sentinel
  object written at startup; `fatal` + error report on failure. It won't catch the soft-delete
  window (the deleted bucket kept serving for ~2 days); see the plan-based check in I1.
- `railway.ts`: new `errors` service (GitHub source, `checkSuites`, build
  `pnpm --filter @traces-host/errors build`, `preDeploy` its migrations, healthcheck `/healthz`,
  watch `/apps/errors/**` and the shared packages) and a second Postgres for it. Secrets are
  `preserve()`d. Web, worker and gateway get `ERRORS_INGEST_URL` (private domain) and their
  `ERRORS_INGEST_KEY`; web gets the OAuth client variables.
- Privacy page: error reports (what they contain, who sees them, how long they're kept); bump
  `LEGAL_LAST_UPDATED`.
- **OWNER:** generate the keys and secrets and set them with `railway variable set --stdin`;
  attach the tracker's domain and DNS; set the alert webhook; pick the retention; an external
  uptime monitor pointed at `/api/health/ready`, the gateway's `/healthz`, the tracker's
  `/healthz` and a keyword check on one public trace page (a monitor on Railway can't report
  Railway being down); Railway usage alerts.
- Tests: `apps/errors/test` (ingest auth, validation, scrubbing, fingerprinting, grouping,
  regression, alert once, retention, session and OAuth callback, CSRF); web OAuth routes
  (admin only, PKCE, expiry, replay, redirect mismatch); `apps/web/test/unit/helpers.test.ts`
  (`errorResponse` reports non-`AppError` errors once); reporter (batching, timeout, no-op);
  readiness and canary against the in-memory store.

**C15 (+ I15, I9 restart policy). Worker has no health signal; restarts give up.** (S–M)
- Now: the worker has no HTTP listener. All services use Railway's default restart policy
  (ON_FAILURE, 10 retries; `docs/DEPLOY.md:53` asserts it, the file doesn't set it).
- Change:
  - `apps/worker/src/health.ts` (`node:http`, on `$PORT`, bound to `::`): `GET /healthz` is 200
    only when the worker has started and isn't stopping, every `boss.getWipData()` worker is
    active, the newest `lastFetchedOn` is under 60 s old, and a cached `select 1` answered within
    2 s. Otherwise 503, including during shutdown. Started before `boss.start()`.
  - Watchdog: unhealthy for more than 5 minutes → log `fatal` and `process.exit(1)` (Railway
    healthchecks only gate deploys, they don't restart a running service).
  - `railway.ts`: worker `healthcheck: "/healthz"`, `healthcheckTimeout: 60`; every service
    `deploy.restartPolicyType: "ALWAYS"`; worker and gateway `replicas: 1` with a comment (the
    gateway's in-flight cap is per process, `gateway.ts:143`).
- Tests: new `apps/worker/test/health.test.ts` with a fake boss; [check-railway].

### Database safety

**C1 (timeouts part). No statement, lock or idle-in-transaction timeouts.** (S)
- Now: `createDb` (`packages/core-server/src/db/client.ts:27-41`) sets no session parameters.
  Web, worker and gateway all use it. PGlite tests don't go through `createDb`
  (`testing.ts:35-43`).
- Change: `CreateDbOptions` gains `statementTimeoutMs`, `lockTimeoutMs`, `idleInTxTimeoutMs`,
  `queueTimeoutSec`, passed to postgres 4.1.1 as `connection: { statement_timeout, lock_timeout,
  idle_in_transaction_session_timeout, application_name }` plus `queue_timeout`. Export
  `DB_PROFILES` for web, gateway and worker, each value read from env (`DB_STATEMENT_TIMEOUT_MS`
  and so on) so it can be tuned without a code change. The shape: web and the gateway answer
  people, so their statements and lock waits must stay short; the worker runs long jobs and needs
  far longer statement timeouts; every profile bounds idle-in-transaction time and how long a
  query may wait for a pool connection. Pick starting values from the slowest query each service
  legitimately runs today. Never `ALTER ROLE`: `migrate.ts` connects as the same role and must
  not inherit these.
- Tests: unit test for the profiles. Watch logs for `57014` (cancelled by timeout) after deploy.
- The search rewrite that removes the expensive query is in Phase 2.

**C6 + I2. Migrations: no lock timeout, silent skips, no rollback policy.** (M)
- Now: `scripts/migrate.ts` sets no `lock_timeout`. Drizzle 0.45 runs every pending migration in
  one transaction and skips any journal entry whose `when` is older than the last applied one
  (`pg-core/dialect.js:57-67`), so migrations merged from parallel branches can be skipped
  silently. Migrations run pre-deploy while the old code serves, and two already drop columns
  (`0005_collection_repos.sql:50`, `0009_credit_split_rates.sql:8`), so redeploying the previous
  version isn't a safe rollback.
- Change:
  - `migrate.ts`: connect with `lock_timeout` (`MIGRATION_LOCK_TIMEOUT_MS`, default 5000),
    `statement_timeout: 0`, `idle_in_transaction_session_timeout: 0`,
    `application_name: "traces-host-migrate"`. Retry `55P03` up to 5 times with backoff (the
    transaction rolls back whole). After migrating, compare every journal entry's hash with
    `drizzle.__drizzle_migrations` and exit 1 if any is missing.
  - New `docs/MIGRATIONS.md` (expand/contract): rollback means redeploying the previous
    deployment, which only works if the schema still serves it. Drops, renames, type changes and
    `SET NOT NULL` ship one release after the code stops using the column. Restore from backup is
    the last resort.
  - One lint, in `packages/core-server/test/pipeline.test.ts` ("schema"): journal `when` values
    strictly increase in `idx` order and tags match the files; migrations after `0009` may not
    contain `DROP COLUMN|DROP TABLE|RENAME|ALTER COLUMN … TYPE|SET NOT NULL|TRUNCATE` unless the
    file carries `-- contract: <reason>`. `0000`–`0009` are grandfathered.
- `CREATE INDEX CONCURRENTLY` support (an `online/` directory run outside the transaction) waits
  until a table passes ~1M rows; see Phase 3.

### Backups and recovery

**I1. No off-site backup, runbook or deletion guard.** (L)
- Now: `railway.ts:44-48` declares the bucket with no backup. `docs/DEPLOY.md:256-272` covers
  recovering from a deleted bucket, not restoring data.
- Change:
  - `ops/backup/Dockerfile` (`postgres:18-alpine` + rclone, matching the Postgres 18 image) and
    `ops/backup/run.sh`: `pg_dump -Fc` to `offsite:db/<date>.dump`, then
    `rclone sync railway:$BUCKET offsite:blobs --backup-dir offsite:blobs-deleted/<date>`. Blob
    keys are write-once since `d932238`, so runs are incremental.
  - New `backup` service in `railway.ts`: Dockerfile builder, a daily `cronSchedule` at a quiet hour,
    `restartPolicyType: "NEVER"`, `checkSuites: true`, watch `/ops/backup/**`, env
    `DATABASE_URL`, the bucket references and `OFFSITE_*: preserve()`.
  - `ops/backup/verify.mjs`: restores a dump into a local Postgres, runs `migrate.ts` (must be a
    no-op), checks row counts and HEADs 100 sampled blob keys off-site. Run by the owner locally.
  - New `docs/RUNBOOK.md`: restore the DB (Railway backup/PITR or dump), restore blobs (rclone into
    a bucket with a new name, following DEPLOY.md's troubleshooting), rotate each secret, quarterly
    restore drill.
  - `scripts/railway-apply.mjs`: refuses unless the tree is clean and `HEAD == origin/main`, runs
    `railway config plan`, and refuses on any create or destroy of a bucket, database or volume
    without `--allow=<name>`. Check the plan's output format (JSON if available) before writing
    the parser. DEPLOY.md: apply only through this script.
  - Optional (needs a Railway token in GitHub secrets): a scheduled read-only `config plan` that
    alerts when it wants to create the bucket, which is exactly what happened last time.
  - Privacy page: say how long backups are kept (it affects erasure requests).
- **OWNER:** create the off-site bucket with versioning or object lock and a put-only key; check
  the current bucket's size for cost; after deploy, `railway config plan` should show
  "1 to add (backup)" and nothing to destroy; trigger one cron run; run `verify.mjs`.
- Tests: [check-railway] asserts the cron and restart settings.

### Gateway (free inference)

Inference stays off until G1, G2 and G3 ship. G1, G2 and G6 need no migration and can go out as a
gateway-only deploy.

**G1. Client request body and `anthropic-beta` reach Anthropic unfiltered.** (M)
- Now: `toAnthropicUpstreamBody` returns `{ ...req, model, messages }`
  (`apps/gateway/src/translate/request.ts:277`); `AnthropicRequest` is a TypeScript interface with
  an index signature (`translate/types.ts:47-63`), nothing strips at runtime. `anthropic-beta` is
  forwarded verbatim (`upstream.ts:35`). `max_tokens` isn't clamped (`request.ts:51`). A client can
  turn on server tools (web search, code execution), `mcp_servers`, priced betas (fast mode, 1M
  context), `service_tier`, `speed`, `container`, `context_management` and 1-hour cache writes
  (billed at 2× input; we charge the 5-minute rate). Cost is computed from four token counts
  (`packages/core-server/src/services/inference.ts:68-75`). The OpenAI path already drops server
  tools (`request.ts:58-61`).
- Change:
  - `sanitizeAnthropicRequest(req, model)` in `translate/request.ts`, called once in
    `gateway.ts` `infer()` right after parsing so both upstream formats and G7's reservation see
    the clamped body. Builds a fresh object from an allowlist: `model, messages, system,
    max_tokens, temperature, top_p, top_k, stop_sequences, stream, tools, tool_choice, thinking,
    output_config.{effort,format}`.
  - `max_tokens = min(req.max_tokens ?? model.maxOutputTokens, model.maxOutputTokens)`;
    `thinking.budget_tokens < max_tokens`.
  - Tools: only those with `input_schema`; drop a `tool_choice` naming a dropped tool.
  - Messages: drop `server_tool_use`, server `*_tool_result`, `mcp_tool_use` and
    `container_upload` blocks; rewrite every `cache_control` to `{ type: "ephemeral" }`.
  - `buildUpstreamRequest` keeps only `anthropic-beta` values in a new admin setting
    `anthropic_beta_allowlist` (jsonb, default `[]`). That needs a column, so until G3's migration
    lands, use a constant allowlist in code.
  - `AnthropicUsageObserver` logs a warning when usage reports `server_tool_use` or a non-standard
    `service_tier` (defence in depth).
- Tests: `apps/gateway/test/translate.test.ts` (allowlist, clamp, cache TTL, tool filtering);
  `gateway.test.ts` (update the beta tests at `:314`/`:332`; upstream body has no `mcp_servers`).
- Before shipping: capture the agent's real `anthropic-beta` values from OpenCode's Anthropic
  provider and seed the allowlist with them, or a feature breaks.

**G2 (+ G11). Interrupted and failed streams are under-billed.** (M)
- Now: usage comes only from what the provider reports in the stream. OpenAI-compatible providers
  report tokens in the final chunk (`translate/response.ts:106-128,214`), Anthropic reports output
  in the closing `message_delta` (`translate/anthropic-usage.ts:49-50`). `relay.ts:176-211` and the
  non-stream abort at `gateway.ts:486` record what was seen. Aborting just before the end gets a
  near-complete answer for $0 (OpenAI-compatible) or input-only (Anthropic). G11: an
  OpenAI-compatible provider that ignores `stream_options.include_usage` records 0 on success too.
- Change:
  - New `translate/estimate.ts`: `estimateInputTokens(req)` (text characters ÷ 4 over system,
    messages and tools; 1,600 per image) and `OutputMeter` (UTF-8 bytes of `text_delta`,
    `thinking_delta`, `partial_json` ÷ 3). Both transforms expose `meteredTokens`.
  - In `respond()`'s `onDone`: when the outcome isn't `ok`, or it is `ok` with all-zero usage on
    the OpenAI path, bill `max(reported, estimated)` per field. Estimate input only when the
    upstream never reported it and only after upstream headers arrived (no charge for requests
    that never reached the provider).
  - `recordUsage` takes `estimated`; the usage row stores it (migration, G3). Credit-earning
    totals (`inference_session_totals`) grow by reported counts only.
  - Admin `usageSummary` shows estimated requests per provider.
- Tests: `gateway.test.ts` "client abort" (`:975`): OpenAI-compatible abort mid-stream costs > 0
  and is marked estimated; Anthropic abort before `message_delta` bills more than 1 output token;
  mid-stream upstream error; OpenAI stream with no usage chunk. Meter unit tests in
  `translate.test.ts`.

**G6. Some provider errors don't fail over, and their messages leak.** (S)
- Now: any 4xx other than 401/403/429 goes straight to the client (`gateway.ts:411-420`), so one
  provider's 402 (out of credit) or 404 (retired model) fails every request even when other routes
  exist. The upstream message is forwarded verbatim (`upstream.ts:123-134`), which can reveal the
  upstream model id.
- Change: fail over on 402, 404, 408, 409, 410. 402 cools the key down for 5 minutes; 404 cools
  the route down (new cooldown key `route:${model}:${provider}`), both logged at error level.
  400/413/422 still go to the client through `sanitizeUpstreamMessage(msg, route, provider)`:
  replace `route.upstreamModel` with the public model id, strip hosts, URLs and request ids, cap
  at 500 characters.
- Tests: `gateway.test.ts` "routing … failover" (404 on route A is served by route B; a 400
  message is scrubbed); update the assertion at `:383`.

**G3. No global spend cap; unset limits mean unlimited; no new-account friction.** (M, migration)
- Now: default 5-hour and weekly limits are nullable and null means unlimited
  (`packages/core-server/src/db/schema.ts:682-683`). The only global control is the manual
  `enabled` switch. `githubCreatedAt` is collected but only used in ranking
  (`ranking/eligibility.ts:24`); `userState` (`inference.ts:350-382`) checks ban and block only.
- Change:
  - Settings: `global_limit_hour_micros`, `global_limit_day_micros`,
    `new_account_min_github_age_days`, `new_account_limit_5h_micros`,
    `new_account_limit_week_micros`, `anthropic_beta_allowlist`. Each setting touches `schema.ts`,
    `SettingsPatch`/`updateSettings` (`inference.ts:646-767`), `DEFAULT_SETTINGS`, and
    `apps/web/src/app/admin/inference/{page.tsx,actions.ts}`.
  - `GlobalSpend` cache in `apps/gateway/src/caches.ts`: every 30 s, `sum(cost_micros)` over the
    last hour and day (uses `inference_usage_created_idx`) plus spend recorded locally since. Over
    a cap → `inference_disabled` ("free inference is paused"); `error` log at 80%. The pause lifts
    as the window rolls.
  - `updateSettings` refuses `enabled = true` while either default limit or both global caps are
    unset.
  - `userState` selects `githubCreatedAt` and `createdAt`; `effectiveLimits` applies new-account
    limits when the GitHub account is younger than the threshold (or its date is unknown). A
    per-user override still wins. Reuses the existing `limit_reached` code, so no protocol change.
  - Credit: spending credit skips the window checks (`gateway.ts:211`), so one user can spend
    their whole credit balance in a burst (the balance cap is a setting; $50 in production
    today). The global caps count credit-funded spend like any other, and the admin page shows
    the current balance cap next to them, so the owner can see when a cap is low enough for a
    single user to trip it. Earning is a rebate on tokens served, so it multiplies across new
    accounts: add a setting for how accounts under the new-account age earn credit
    (`packages/core-server/src/services/credit.ts`, where a published session's earning is
    computed; the session still publishes). If that setting restricts earning, the Traces Code
    earn-terms page shows the restriction.
- Tests: `packages/core-server/test/inference.test.ts` (validation, new-account limits);
  `gateway.test.ts` "admission checks" (global cap trips and recovers).

### Web availability and quick auth fixes

**W1. Whole traces are parsed in the web process on anonymous requests.** (M–L)
- Now: `GET /api/v1/traces/:id/content` (`apps/web/src/app/api/v1/traces/[id]/content/route.ts:29`,
  and `?revision=pending` at `:15-21`) goes through `readCanonical`
  (`packages/core-server/src/services/shared.ts:85-97`): download, gunzip up to
  `max(200 MB, sizeBytes + 1)`, `JSON.parse`, zod `parseTrace`, then `Response.json`. No limit,
  anonymous for published traces; the trace page uses it above 400 KB
  (`trace-viewer.tsx:53`). Same shape: `PATCH /traces/:id` rewrites the canonical synchronously,
  twice with a pending revision (`traces.ts:304-314`); `GET /download` converts inline on a miss,
  anonymous included (`traces.ts:214-225`); `publishPendingRevision` (`traces.ts:471`) parses and
  reindexes in web.
- Key fact: the worker validates before storing (`processing.ts:83-116` → `writeRevisionBlob`,
  `revisions.ts:44-63`) and web edits go through `readCanonical` → `rewriteCanonical`, so stored
  blobs are server-written and valid. Re-validating on read is redundant. Caveat: blobs written
  before migration `0003` may lack the zod-defaulted `usage.estimated_cost_usd`
  (`packages/format/src/schema.ts:76`); the web app doesn't read it.
- Change:
  1. `openStoredBlob(ctx, row)` in `shared.ts` → `{ stream, compressedBytes }`; services
     `traces.openContent(id, viewer)` and `traces.openPendingContent(id, viewer)` reuse the
     existing visibility checks (`loadView`/`loadPending`).
  2. The content route keeps its ETag/304 logic. With `accept-encoding: gzip`, return the stored
     gzip stream as is (`content-encoding: gzip`, `content-length`, `vary: accept-encoding`).
     Otherwise pipe through `zlib.createGunzip()` with a byte counter. No JSON parse either way.
     Next's compression skips responses that already set `content-encoding`; browser `fetch`
     decodes transparently.
  3. `readCanonical` caps at `sizeBytes + 1` when known (instead of `max(...)`). New
     `limits.maxSyncParseBytes` (env-overridable) for download conversion, PATCH and
     publish-pending.
  4. Download on a conversion miss: new IP limit `convert` and `409 too_large` above
     `maxSyncParseBytes`, pointing to the canonical download or exports.
  5. PATCH: new `RATE_LIMITS.traceRewrite` per user on the rewrite path, and a per-process
     semaphore so only one very large rewrite runs at a time. No size rejection: redacting a leak
     must always be possible.
- Rate-limit values in this plan (W1, W2, W8, G4) all go in the existing tables (`RATE_LIMITS` in
  `ranking/constants.ts`, `IP_RATE_LIMITS` in `apps/web/src/server/http.ts`); the owner sets the
  numbers when each PR is reviewed.
- Tests: `apps/web/test/routes/traces.test.ts` (gzip headers, 304, identity fallback, pending
  stream; teach `helpers.call` to gunzip), `packages/core-server/test/revisions.test.ts`
  (`traceRewrite`).
- The pending-page summary columns (it parses the whole pending trace on each render,
  `drafts/[id]/pending/page.tsx:39-46`) are Phase 3.

**W2 (anonymous reads). Rate limits on search and content.** (S)
- Now: the limiter is a Postgres token bucket (`rate-limit.ts`, row `FOR UPDATE`), keyed
  `ip:<action>:<ip>` by `limitByIp` (`apps/web/src/server/http.ts:179`). Every limited request
  costs a write transaction, so using it on hot anonymous reads is itself a cost.
- Change: `limitByIpLocal(req, action)` in `http.ts`, an in-process LRU token bucket (10k keys).
  Apply to `GET /api/v1/traces` (search), `/collections/search` and content, where a request's
  cost grows with the trace's compressed size so large traces use up the allowance faster.
- Tests: `traces.test.ts` (429 with `retry-after`); `test/unit/helpers.test.ts` (bucket with a
  fake clock). Per replica only; fine at one replica.
- The mutation limits are Phase 2.

**W3. Username takeover through the Clerk username fallback.** (S)
- Now: `users.ts:116-134` takes `gh?.username ?? data.username`, then renames any other row
  holding that name. A user without a linked GitHub username who sets a Clerk username can take
  `/u/<victim>`. `resolveLocalUser` uses the same path.
- Change: take the username from GitHub only, otherwise `existing?.username ?? user-<id>`. Run the
  rename-others update only for GitHub-sourced names, and never against a row with the same
  `githubId`.
- **OWNER (read-only):** look for affected rows:
  `select id, username, github_username from users where github_username is null or
  lower(username) <> lower(github_username)`.
- Tests: `packages/core-server/test/moderation-users.test.ts` ("syncs Clerk users…").

**W5. Device-flow API keys never expire.** (S) `apps/web/src/server/context.ts:71` sets
`secondsUntilExpiration: null`; the settings page defaults to 90 days. New env
`DEVICE_API_KEY_TTL_DAYS`, which the owner sets (default it to whatever the settings page uses, so
the two agree). Existing keys are unaffected. The CLI already maps 401 to
`UnauthorizedError`; add a "run `traces login` again" hint. Tests:
`apps/web/test/routes/device-webhook.test.ts`.

**W6. OAuth tokens from any Clerk OAuth app are accepted.** (S) `apps/web/src/server/auth.ts:27-28`
ignores `clientId` and `scopes`. Accept `oauth_token` only when `CLERK_OAUTH_CLIENT_ID` is set,
matches, and the scopes include `profile`; with it unset, reject all OAuth tokens (the fallback
device flow uses API keys). Document in DEPLOY.md that a wrong value locks out device-grant users.
Tests: `apps/web/test/routes/auth.test.ts` (extend the Clerk mock with `clientId`/`scopes`).

### Release automation

**I5 (+ R13, G13). Releases run from a laptop.** (M) Builds A1's release flow.
- Now: `packages/cli/scripts/release.mjs` only warns off `main` (`:217`), passes
  `--provenance=false` outside CI (`:358`), and prints the git commit and tag after publishing
  (`:385-392`). The agent's `release.mjs` is similar (`:324,635`). Both treat a failed
  `npm whoami` as fatal (`:224-231`, `:357-364`), which breaks under OIDC trusted publishing.
- Change, scripts (both `release.mjs`):
  - New `prepare <bump>` mode for the release PR (A1 step 2): bump the version files, move the
    changelog's `Unreleased` section, run every check and `npm publish --dry-run`. It publishes
    nothing and doesn't commit; the agent commits on its branch.
  - New `publish` mode for CI: require the GitHub Actions OIDC environment, skip `npm whoami`
    there, never disable provenance, publish exactly the inspected tarball.
  - Emergency laptop release behind `--local-publish`: refuse unless on `main` with
    `HEAD == origin/main` after a fetch; bump → pack → commit + tag → publish →
    `git push --atomic origin main <tag>`, undoing the commit and tag if publish fails.
  - `publishConfig.provenance: true` in every published package.
- Change, workflows: `.github/workflows/release-cli.yml` and `release-agent.yml`. Each triggers
  on a push to `main` that changes its package's version (plus a manual run with `--dry-run`).
  Each one:
  - checks the version isn't on npm yet;
  - waits for approval on the protected `release` environment;
  - publishes with `permissions: { id-token: write, contents: write }` and npm ≥ 11.5;
  - tags `cli-v<version>` or `code-v<version>` and creates the GitHub release from the changelog.

  The agent workflow also installs bun from upstream's `packageManager`, builds all 12 targets on
  `ubuntu-latest` and smoke-tests on the host.
- ~~**OWNER:** configure npm trusted publishers for 14 packages (cli, code and 12 `code-<target>`);
  new platform packages may need a token once.~~ Done 2026-12-03 (PRODUCTION_READINESS_PLAN.md,
  "Release record").
- DEPLOY.md: raise `MIN_AGENT_VERSION` only after the CI publish succeeds.
- Verify: a manual run with `--dry-run`.

### Redaction (one CLI release)

All output-changing fixes ship together as `redact@0.3.0` so users are forced to upgrade once.
After that CLI is on npm `latest`, raise `MIN_REDACTOR_VERSION` and `MIN_CLI_VERSION` (see
[Releases](#releases-and-version-gates)). Suggested internal order: quick ones (R12, R5, R6, R10,
R14), then R2 with the corpus fix, R4, R15, R1, then R3, R7, R8, R9, R11.

**R1. `--publish --yes` publishes without name detection and without review.** (M)
- Now: `packages/cli/src/commands/upload.ts:183` sets `allowDownloadPrompt: !opts.yes && !opts.json`,
  so a fresh machine never downloads the model; `loadNer` returns null and redaction continues.
  A previously declined download turns NER off in `packages/sdk/src/traces.ts:184` with the same
  status as a deliberate `--no-ner`, so callers can't tell them apart. `ner_disabled` is `info`
  (`packages/redact/src/pipeline.ts:419-424`), `ner_failed` is `warn` (`:282-287`). Same gap in RPC
  `upload` with `publish: true` (`packages/cli/src/rpc/methods.ts:278`), the TUI
  (`tui/App.tsx:327`) and Traces Code's `/traces publish`
  (`apps/agent/overlay/packages/core/src/plugin/traces/upload.ts:118-129`).
- Change:
  - `RedactionContext` (all six constructors) and `PreparedTrace` carry `nerStatus` and
    `nerOptOut`. `nerOptOut` is true only for `--no-ner`, RPC `ner: false` or `redact.toml`
    `ner = false`. A declined download reports `"declined"`, not disabled.
  - One check in `uploadPrepared` (`packages/sdk/src/core/upload.ts:175`): throw
    `NerRequiredForPublishError` when publishing and NER didn't load (or failed) and the user
    didn't opt out. The message names the model and its size and offers `--download-ner`,
    an interactive run, or `--no-ner`.
  - New `upload --download-ner` (accepts the download under `--yes`). Interactive runs with
    `--publish` prompt again even after an earlier decline.
  - RPC: new `RPC_ERROR.nerRequired` in `packages/cli-protocol`; the Traces Code plugin offers the
    download or an explicit "publish without name detection". The TUI disables Publish with an
    explanation.
  - Redaction flags: `ner_disabled` stays `info` only when opted out; otherwise a new
    `ner_not_run` at high severity. `ner_failed` becomes high.
  - Web follow-up: publishing a draft from the site requires acknowledging `ner_not_run`.
  - Drafts without NER stay allowed (they are reviewed before publishing).
- Tests: `packages/sdk/test/upload.test.ts` (matrix: loaded / disabled / declined /
  not downloaded / unavailable / failed × publish / draft), `sdk/test/ner.test.ts`,
  `packages/cli/test/commands.test.ts`, `cli/test/rpc.test.ts`, `packages/agent-core/test/cli.test.ts`,
  `packages/redact/test/ner.test.ts`.
- Breaks scripted `upload --publish --yes` on machines without the model. Intended; say so in the
  release notes.

**R2. Object keys and numbers in tool arguments are never redacted or verified.** (M)
- Now: `mapUnknown` (`packages/format/src/walk.ts:36-45`) copies keys as is and returns numbers
  untouched. The recall corpus can't see this because `allText`
  (`packages/redact/test/corpus/build.ts:230`) walks values only.
- Change:
  - `mapUnknown` maps keys too (`StringContext.argKey`). Collisions after redaction keep the first;
    later ones get `#2`, `#3`. Keys never get whole-file replacement.
  - Safe integers with at least 7 digits are scanned as strings with `{ numeric: true }`; if
    anything was found the value becomes the placeholder string. Integers above 2^53 are always
    stringified and scanned. Numeric items run only hints, card (Luhn), SSN and phone (10–15
    digits and valid per libphonenumber), not entropy.
  - Verification covers keys and numbers.
- Tests: `packages/format/test/format.test.ts`, `packages/redact/test/pipeline.test.ts`; switch
  `allText` to `JSON.stringify(trace)`; key and number plants in `test/corpus/plants.ts`; epoch
  milliseconds, PIDs, byte sizes and order ids in `fp.ts` (the false-positive suite).

**R4. Text shaped like a placeholder hides what's inside it.** (M)
- Now: `[REDACTED_X: <up to 80 chars>]` counts as an existing placeholder
  (`packages/redact/src/detect/common.ts:44`), overlapping detections are dropped (`resolve.ts:27`),
  strings that are exactly `[REDACTED_FILE_CONTENT: …]` are skipped (`pipeline.ts:50,149,336`), and
  verification uses the same exclusions. Worse, `isPlaceholderValue` (`common.ts:75`) treats any
  value *containing* `[REDACTED_` as a placeholder, which disables secret rules and entropy for it
  (`rules/engine.ts:117,143`).
- Change: `Redactor.trusted: Set<string>` holds every placeholder minted in this run plus each
  `replaceWith`; `placeholderSpans(text, trusted)` returns only those, threaded through `apply`,
  `redactName`, `Scanner.scan`, `verify` and `manual.ts`. Delete the whole-string file-placeholder
  skip. `isPlaceholderValue` matches exactly `^\[REDACTED_[A-Z0-9_]+_\d+\]$`. For re-redaction
  (input already has a `redaction` block), also trust numbered placeholders found in the input,
  never the `: <text>` form.
- Tests: `pipeline.test.ts` (a fake `[REDACTED_X: /Users/<name>/acme]` gets rewritten),
  `properties.test.ts` (idempotence, the main regression risk), `corpus.test.ts`.

**R15. Verification uses the same scanner that missed the value.** (M)
- Now: `pipeline.ts:333-365` re-runs the scanner for high-confidence secrets only, so it catches
  overlap bugs, not misses.
- Change: new `verify-literal.ts` with `literalCheck(trace, hints)`: case-insensitive `indexOf`
  (no shared regex) over `JSON.stringify(trace)`, which covers keys, numbers, names, models and
  versions. Literals: home directories, usernames of 4+ characters (shorter ones only in
  `/Users/x` and `/home/x` forms), emails, full names, git owners, GitHub username, project roots,
  deny terms. Matches block upload (category `identity`). Also block any surviving
  `/(Users|home)/<seg>/` or `C:\Users\<seg>\` path that isn't a placeholder. Update REDACTION.md's
  "the final check is narrow".
- Tests: `pipeline.test.ts` (`verifyTrace`), `corpus.test.ts` (clean output never blocks), and a
  negative test that disables R2's key mapping and expects a block.

**R3. Names in git output.** (S) No rule for `Author: Name <email>` and trailers; NER doesn't scan
plain tool output (`pipeline.ts:241-251`). New `detectGitPeople` in `detect/paths.ts` (label
PERSON): always, line-anchored `Author|Commit|Co-authored-by|Signed-off-by|Reviewed-by|Acked-by|
Tested-by|Reported-by|Suggested-by|Helped-by: name <…>`; with git context only, `git blame`,
`git shortlog` and `user.name=` forms. Skip names whose email is on the noreply allowlist, `[bot]`
accounts, `GitHub`, `dependabot`. Tests: `test/pii.test.ts`, plants, and a `git log` with a Claude
co-author in `fp.ts`.

**R5. Redactor version drift; the version gate is optional.** (S)
- Now: `.railway/railway.ts:91` has `MIN_REDACTOR_VERSION: "0.1.0"`, `version.ts` says
  `redact@0.2.0`, `packages/redact/package.json` says `0.1.0`. The gate only runs when the
  `x-traces-client` header is present (`apps/web/src/server/http.ts:49`).
- Change: sync `package.json` with `version.ts` and add a test that they match
  (`test/util.test.ts`). New `requireClient` route option: upload create/complete return 426
  without the header. Follow-up in core-server: check `redaction.redactor_version` in the
  uploaded trace at completion (the header can be forged). REDACTION.md "Limitations": a modified
  client can skip redaction and the server can't tell.
- `MIN_REDACTOR_VERSION` → `0.2.0` now (after Phase 0 step 6), → `0.3.0` after this release.

**R6. `agent_version` passes through raw.** (S) Skipped by redaction and verification
(`pipeline.ts:48`), a free string from the session file (`codex.ts:712`, `claude-code.ts:651`,
`opencode.ts:698`). Keep it only if it matches
`^\d+(\.\d+){1,3}([-+][0-9A-Za-z.-]{1,32})?$` and is ≤ 64 characters, else null; same check in
`parsers/util/build.ts` `finalizeTrace`; remove it from `SKIP_FIELDS`. While there, validate
`ImagePart.mime`. Tests: `pipeline.test.ts`, `parsers/test/codex.test.ts`.

**R7. Model and tool names are only checked against identity hints.** (S–M) (`pipeline.ts:47`,
`:358`.) New `detect/names.ts`. `normalizeModel`: `ft:<base>:…` → `ft:<base>`; Bedrock ARNs,
`projects/…/models/X` and `accounts/…/models/X` keep `X`; anything else gets a full scan.
`normalizeToolName`: `mcp__<server>__<tool>` keeps the server only if it's on a public allowlist
(github, playwright, context7, filesystem, linear, sentry, slack, notion, …), else
`mcp__[REDACTED_MCP_SERVER_n]__<tool>`. OpenCode MCP tools have no prefix and stay covered by
hints and the deny list only; document it. Tests: `pipeline.test.ts` (`:134`),
`packages/pricing/test/resolve.test.ts`.

**R8. Only the first working directory is rewritten.** (M) `claude-code.ts:344` (`cwd ??=`), same
for Codex and Pi. Worktrees outside the project (`~/.t3/worktrees/<repo>/…`) and roots like
`/srv/clientco` stay as written. `ParseResult.extraRoots` (every distinct cwd), passed as
`IdentityHints.extraRoots`; `compileHints` maps each to `/workspace/project-2`, `-3`, … (or keeps
the base name with `keep_project_name`). Generic rule in `paths.ts` for
`/(srv|opt|data|mnt|media|Volumes|var/www)/<seg>` unless `<seg>` is on a public allowlist
(homebrew, local, Macintosh HD, …). Tests: `parsers/test/claude-code.test.ts`,
`redact/test/hints.test.ts`, `fp.ts` (`/opt/homebrew`, `/usr/local`).

**R9. Bare hex API keys are missed.** (M) `detect/entropy.ts:72-78` skips hex-only strings without
a nearby keyword (and letter-only hex even with one). New `entropy-hex` rule (medium confidence):
32 or ≥ 48 hex characters (not 40) in a value position (after `=`, `:`, `Bearer`, a URL query
value, a quoted value), skipped when the preceding 48 characters mention sha, md5, hash, digest,
checksum, commit, etag, integrity, id or object. Tests: MD5 log lines, ETags, Mongo ObjectIds and
`sha256sum` output in `fp.ts`; `?key=<32hex>` and `X-Api: <32hex>` plants. The false-positive rate
must stay ≤ 2% (`corpus.test.ts:93`); check `perf.test.ts`.

**R10. Session files are read whole.** (S) `claude-code.ts:637`, `pi.ts:276`, `gemini-cli.ts:134`,
`zstd.ts:35`; `inflate` has no output cap. `readSessionText(path, max)` in `util/fs.ts` checks
`stat` first and throws `SessionTooLargeError` above a limit set by env `TRACES_MAX_SESSION_MB`;
`inflate` stops at its own output limit and returns `complete: false` with a warning. Both
defaults must stay under Node's maximum string length, so a too-large session fails with a clear
message instead of a crash. Tests: parser tests with a tiny limit.

**R11. Re-uploading after a deny-list change is skipped as unchanged.** (S)
`sdk/src/core/upload.ts:70-79` and RPC `sameContent` (`methods.ts:251`) compare unredacted
content only. `PreparedTrace.redactionFingerprint` = sha256 of redactor version, NER backend,
deny/allow lists, ner, strength, keep_project_name and a hash of the hints; stored (optional) in
`UploadRecord`, compared by both. Missing counts as changed, so every past upload re-uploads once
after upgrading. Tests: `sdk/test/traces.test.ts:36`.

**R12. API token sent over plain http.** (S) `sdk/src/api/client.ts:49` accepts `http://` for any
host. Allow it only for `localhost`, `*.localhost`, `127.0.0.0/8` and `[::1]`, or with
`TRACES_ALLOW_INSECURE_HTTP=1`. Tests: `sdk/test/auth.test.ts`.

**R14. `onnxruntime-node` downloads from NuGet on install (linux/x64).** (S) Docs only:
`packages/cli/README.md` and `docs/CLI.md` explain `ONNXRUNTIME_NODE_INSTALL=skip` and
`traces doctor`. If the install fails, NER is unavailable and R1 stops publishing with a clear
error.

### Legal contact

**I8. The only legal, privacy, security and DMCA channel is public GitHub issues.** (S code +
OWNER)
- Now: `apps/web/src/components/legal-page.tsx:10`. Terms tell people to report security issues
  "privately" through it (`terms/page.tsx:827`); the copyright section (`:969-1004`) asks for name,
  address and phone number, then routes them to a public issue. `REPO_URL` (`terms:18`) is derived
  from the same constant.
- Change: constants `LEGAL_EMAIL`, `ABUSE_EMAIL`, `SECURITY_EMAIL` and a separate `REPO_URL` in
  `legal-page.tsx`. Terms `#copyright`: the designated agent's name, address, email and DMCA
  registration number. Terms `#contact` (`:1492-1505`), Privacy `#contact` (`:1611-1632`) and
  Privacy `:72-75` lead with the email; GitHub stays for public matters. New `SECURITY.md`. Bump
  `LEGAL_LAST_UPDATED`.
- **OWNER:** domain email and forwarding; register a DMCA designated agent with the US Copyright
  Office (the address you register is public); lawyer review of Terms and Privacy (Oklahoma law, individual operator, no EU/UK Art. 27
  representative).
- The anonymous report form (W8) is Phase 2.

---

## Phase 2: early beta

### Gateway

**G4. Admission order, timeouts, per-user rate limit.** (S–M) The token is checked before the body
is read (`auth.ts:43`), but the in-flight cap is checked after reading up to 32 MB
(`auth.ts:70` vs `gateway.ts:204`), the body read has no deadline, and the comment on
`server.requestTimeout = 0` (`index.ts:40-41`) is wrong (it bounds receiving the request only).
`/tc/1/usage` runs about six queries per call. Split `authenticate` into `authHeaders` and
`verifyBody`; after `authHeaders`, a per-user token bucket (`userRequestsPerMinute`, an admin
setting),
then take the in-flight slot before reading the body (released on any later failure); 60 s body
deadline; `server.requestTimeout = 120_000`; cache `/tc/1/usage` per user for 15 s, invalidated on
record. Tests: `gateway.test.ts`, `node.test.ts`.

**G5. A failed usage write is lost.** (M, migration) `gateway.ts:278-295` only logs. The cached
user state doesn't outlive the failure; the hole is that the unrecorded spend is invisible to
admission. A `requestId` per request and a partial unique index make `recordUsage` idempotent;
retry at 0.5, 2 and 8 s, then an in-memory `UsageSpool` (10k cap) flushed by the timer and on
`close()`. Spooled spend counts in G7's pending ledger. Above 1,000 spooled rows, fail closed
(`inference_disabled`). Tests: `inference.test.ts` (same id twice charges once), `gateway.test.ts`.

**G7. Limits are checked, not reserved.** (M) `gateway.ts:213-228`; any credit, even 1 micro,
skips the window check. `Reservations` in `caches.ts` (per user: reserved + pending from G5).
Reservation = estimated input cost + clamped `max_tokens` × output price. Credit admits only when
`credit > reserved`; windows refuse when `spent + reserved >= limit`. Released after the usage
write commits. Per replica (one replica; documented). Tests: `caches.test.ts`, `gateway.test.ts`.

### Web

**W2 (mutations).** (S) Postgres `limitByIp` plus per-user limits on: `POST /collections/:id/members`
(new `invite` IP bucket and `RATE_LIMITS.collectionInvite` in `addMember`); `POST …/items`
and `…/items/bulk` (`collectionItem`, bulk costs `ceil(n / 50)`); `DELETE …/vote` (reuse `vote`
and consume `vote:${userId}` in `ranking.unvote`). Wire the unused `IP_RATE_LIMITS.deviceDecide`
(`http.ts:174`): `clientIp` accepts `Headers`, the device actions (`cli/device/actions.ts:15`,
`actions.ts:34`) call `limitByIpHeaders`. Tests: `collections-exports.test.ts`,
`device-webhook.test.ts`.

**W7. Webhook ordering recreates deleted users.** (S–M, migration) A delayed `user.updated` after
`user.deleted` inserts a fresh row (`users.ts:97-110,169-173`). New table
`deleted_clerk_users (clerk_user_id text primary key, deleted_at timestamptz)`, written on
`user.deleted` and in `deleteUser`; `upsertFromClerk` ignores tombstoned ids; `resolveLocalUser`
returns unauthorized. Optional `users.clerk_updated_at` to drop stale updates. Mention the opaque
id in the privacy notice. Account deletion currently also deletes traces under legal hold
(`ignoreLegalHold: true`); keep that unless the owner decides otherwise (see Decisions). Tests:
`moderation-users.test.ts`, `device-webhook.test.ts`.

**W8. Reporting requires an account.** (M, migration) `api/v1/traces/[id]/report/route.ts:8`
calls `requireUser`; the UI says "Sign in to report" (`trace-actions.tsx:483`). A person whose
data leaked must create a GitHub-linked account and accept the Terms. Use `getViewerOrNull`; for
anonymous reports: IP limits (`reportAnon`, local + Postgres), a honeypot field, a signed
timestamp that rejects instant (scripted) submissions, optional contact email (≤ 254 chars).
`moderation.createAnonymousReport` never auto-quarantines; leak reasons sort first in the admin
queue. `reports` gains `reporter_contact` and `reporter_ip_hash` (HMAC); `reporter_id` is already
nullable. Cleanup purges the contact on resolution or after a retention period the owner sets
(stated on the Privacy page). Extend `ReportRequest` in
api-contract. The Privacy page currently says "we do not store your email address": update it.
Tests: `traces.test.ts` ("votes and reports"), `moderation-users.test.ts`.

### Core server and worker

**C1 (search).** (M) The `cm` CTE (`search/service.ts:224-235`) ranks every matching chunk,
including drafts, quarantined and removed traces, for every sort, before the published filter and
`LIMIT`. Compute `cm` only for relevance sort; a materialized `cand` CTE (traces ⋈ users with
`filterConditions` and a match on chunks, header or trigram, ordered by header match then
`hot_score`, limit 1,000); rank only candidates via `LEFT JOIN LATERAL (select max(ts_rank_cd …))`.
Tests: `test/search.test.ts` (drafts and banned authors never rank, candidate cap, stable
pagination). Relevance results stop at 1,000 candidates.

**C2. A stuck export is reused forever.** (S–M) `exports.ts:216-234` reuses `queued`/`building`
rows of any age; cleanup ignores them; the retry (`:572-575`) and final-failure updates have no
status guard (can resurrect an invalidated export); the claim (`:364`) lets a duplicate job steal
a `building` row. Reuse only rows younger than 4 h; claim `queued` or `building` older than the job
expiry; guard retry and failure writes with `status = 'building'`; wrap `queue.send` (`:277`) and
mark the row failed if it throws; a cleanup step fails `queued`/`building` rows older than 4 h and
queues their blob for deletion (C4). Tests: `test/collections-exports.test.ts`.

**C3. A skipped upload blocks re-uploads for 24 h.** (S) `processing.ts:286-289` leaves the upload
`processing` when it loses a race; `update()` (`traces.ts:333-344`) doesn't call
`assertNoUploadInFlight` (`:422`), so a web edit during reprocessing triggers it, and
`createUpload` returns 409 (`uploads.ts:99-104`). Call the assertion inside `update()`'s
transaction; retry processing in-process up to 3 times on a revision change, then mark failed
("Trace changed during processing; upload again"); new `limits.processingStuckMinutes` (90) for
`failStuckUploads`. Tests: `test/revisions.test.ts`, `test/infra.test.ts`.

**C4. Blob deletions are never retried; one failure stops cleanup.** (L, migration)
`deleteBlobsQuietly` (`shared.ts:101`) only logs; `purgeRemovedTraceContent` marks the purge
before deleting; `deleteUser` and `deleteTraceInternal` (`traces.ts:725-731`) do the same; cleanup
steps that call `deleteMany` throw and skip every later step (stuck uploads, purge, credit
expiry).
- Table `pending_blob_deletes (id bigserial, key text, is_prefix bool, reason text, created_at,
  attempts int, next_attempt_at timestamptz, last_error text)`, indexed on `next_attempt_at`.
- `services/blob-outbox.ts`: `enqueueBlobDeletes(tx, …)` in the same transaction that makes blobs
  unreachable (purge, `deleteUser`, `deleteTraceInternal`, export invalidation, manual-redaction
  update); `flushBlobDeletes` after commit replaces `deleteBlobsQuietly`; `drainBlobDeletes(ctx,
  500)` with `FOR UPDATE SKIP LOCKED` and backoff `2^attempts` minutes, capped at a day.
- `BlobStore.deleteManyBestEffort(keys) → { failed }` (S3 and memory).
- Cleanup: each step wrapped in `step(name, fn)` (catch, log, record `failedSteps`; the job doesn't
  throw); step 1 nulls `blobKey` only for keys actually deleted; new drain step.
- Tests: `test/infra.test.ts` (a failing `deleteMany` doesn't stop later steps; the outbox
  retries), `legal-enforcement.test.ts`, `moderation-users.test.ts`.

**C5. Worker memory per job.** (M) Up to 200 MB decompressed (`util/gzip.ts`), then string,
parsed object, canonical copy and `gzipJson` (stringify + Buffer + `gzipSync`, keeping `json` only
to hash it, `revisions.ts:50-58`) all at once: roughly 1–1.5 GB per large trace, with two
processing jobs and one export allowed. `gzipJson` hashes the raw bytes, drops `json`, uses async
`zlib.gzip`; scope buffers in `loadAndValidate` so they can be collected; `WORKER_PROCESS_CONCURRENCY`
and `WORKER_EXPORT_CONCURRENCY` (default 1 each); `MAX_DECOMPRESSED_BYTES` env override; infra sets
`NODE_OPTIONS=--max-old-space-size` to ~75% of the worker's RAM. Tests:
`apps/worker/test/consumers.test.ts`, `test/infra.test.ts`.

**C9. pg-boss: dedupe comment is wrong; no dead letters or backoff.** (M) In pg-boss 12.40.0 a
`standard` queue ignores `singletonKey` without `singletonSeconds` (`queue/jobs.ts:28`). Policies:
`short` for `trace.process`, `export.build`, `github.refresh`, `pricing.recompute`; `stately` for
`cleanup`, `ranking.hot-refresh`, `reputation.recompute` (runs never overlap). `retryBackoff: true`
and `retryDelayMax`; `heartbeatSeconds: 60` for processing and exports; `deadLetter: "jobs.dead"`.
Policy can't be updated in place, so `ensureQueues` recreates a queue whose policy differs only
when it is empty, and warns otherwise. Tests: `test/pgboss-queue.test.ts`. **OWNER:** confirm on
staging that a duplicate `send` returns null (not testable in memory).

**C10. Missing indexes for user deletion.** (S, migration) `reputation_events(voter_id) WHERE
voter_id IS NOT NULL`, `audit_log(actor_id)`, `reports(reporter_id)`, `collection_items(added_by)`,
`collection_members(added_by)`, `uploads(user_id)`, `exports(collection_id)`,
`inference_credit_events(actor_id)`. Plain `CREATE INDEX IF NOT EXISTS` with C6's `lock_timeout`
is fine at current size. Test: indexes present in `pg_indexes` (`pipeline.test.ts`).

**C13. S3 client has no timeouts.** (S) `storage/s3.ts`: `requestHandler: { connectionTimeout:
5000, requestTimeout (web 15 s, worker 60 s), throwOnRequestTimeout: true, socketTimeout: 30000 }`,
`maxAttempts: 3`, passed through `S3BlobStoreOptions.timeouts`. Test: `test/infra.test.ts`.

**C14. Worker DB pool smaller than its handler concurrency.** (S) Pool `max` is 6 while up to 9
handlers can run, and with no queue timeout a waiting query waits forever. `totalConcurrency(base)`
from `consumers.ts`; pool = total + 2. Document the connection budget in DEPLOY.md (web 10 per
replica, worker ~11, pg-boss 6, gateway 10; stay under `max_connections`). Test:
`consumers.test.ts`.

### Infra and docs

**I6. Stale docs.** (S) DEPLOY.md "Not verified yet" (`:288-306`) becomes "Verified in production
(2026-11-29+)", keeping only items still open; say whether staging exists. The archived plans keep
their status lines as written (they are history), with one added line each:
"Archived 2026-12-02; deployed to production 2026-11-29/30."

**I7. `APP_URL` is the Railway domain; the clients use `traces.host`.** (S, careful)
- Now: `railway.ts:58-60` sets `APP_URL` to the generated domain and declares no `domains`; the CLI
  defaults to `https://traces.host` (`packages/sdk/src/core/context.ts:9`); `metadataBase`, OG,
  robots and llms.txt use `APP_URL`.
- Change: `defineRailway((ctx) => …)` with `ctx.isEnvironment("production")`: on `web`,
  `domains: [{ domain: "traces.host", port: <the port it is attached on> }]` and
  `APP_URL: "https://traces.host"`; other environments keep the generated domain. Optionally
  redirect `*.up.railway.app` to the canonical host in `proxy.ts`.
- **OWNER:** first check how `traces.host` is attached today. `railway config plan` must show **no
  change** to `customDomains`; if it shows a delete or re-create, abort (the certificate would be
  reissued, with downtime). Update the Clerk webhook URL to match.
- Verify: [check-railway] for both environments.

**I11. Env validation gaps.** (S) `MIN_CLI_VERSION` and `MIN_REDACTOR_VERSION` aren't checked as
semver (`MIN_AGENT_VERSION` is, `apps/web/src/server/env.ts:21-31`); `APP_URL` silently defaults to
`localhost:3000` (`packages/core-server/src/config.ts:36`); Clerk keys aren't in the schema. Add
semver refinements; when `RAILWAY_ENVIRONMENT` is set, require `APP_URL` and reject localhost;
validate `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (`pk_(test|live)_`), `CLERK_SECRET_KEY` (`sk_`),
`CLERK_WEBHOOK_SIGNING_SECRET` (`whsec_`), requiring `_live` in production; a `publicAppUrl()`
helper for layout, robots and llms. **OWNER:** check production variables before deploying (a bad
value fails `/api/health` and the old deploy keeps serving). Tests: unit tests.

---

## Phase 3: later

**G8. Replay window.** (S) An LRU `ReplayCache` keyed by token id, timestamp and signature, kept
600 s; a repeat gets `bad_signature`. A signature version covering `anthropic-beta` and
`x-tc-client` isn't needed once G1's allowlist is in place.

**G9. Token lifetime and bans.** (M, migration) `TOKEN_TTL_SEC` (1 h today) becomes a setting the owner
can shorten; whatever value is chosen must stay inside the `agentToken` mint rate limit, since a
shorter lifetime means more mints. `users.agent_tokens_not_before`, set on ban, API-key revoke and a new admin
"revoke agent tokens" action; tokens issued before it are refused. A 60 s sweep aborts in-flight
streams of banned users. Device binding deferred. Tests: `inference.test.ts`, `gateway.test.ts`,
`apps/web/test/routes/agent.test.ts`.

**G10. Token secret rotation.** (S) Optional `kid` in the token payload; keyring
`AGENT_TOKEN_SECRETS="k2:…,k1:…"` falling back to `AGENT_TOKEN_SECRET`. Gateway first, then web.
Tests: `packages/agent-protocol/test/protocol.test.ts`, `config.test.ts`.

**G12. Tell agent users their prompts go to third-party providers.** (S) A notice on
`apps/web/src/app/cli/device/page.tsx` for the Traces Code client and a one-time toast in the agent
overlay on first gateway use, linking to TRACES_CODE.md "What traces.host sees".

**W4. Contributors are added without consent.** (M, migration) `collections.ts:836-865` adds them
immediately and publicly. `collection_members.status` (`invited` | `active`, default `active` so
existing rows are unchanged) and `accepted_at`; filter `active` in `collectionRoleOf` (`:181`),
`contributorsOf` (`:446`), `listMembers`, `listByOwner` (`:516`) and `listContributing`; invitation
list and accept routes; dashboard panel; COLLECTIONS.md (`:65` documents the current behaviour)
and API.md. Deploy the readers before the writer.

**W1 (pending page).** (M, migration) `drafts/[id]/pending/page.tsx:39-46` parses the whole pending
trace on every render. Nullable `trace_revisions.title`, `risk_flags`, `input_tokens`,
`output_tokens`, filled in `insertRevisionRow`; parse only when they're null and the trace is under
400 KB.

**C8. Ranking transactions.** (M) `recomputeAll` (`ranking/service.ts:306-410`) is one transaction
over everything and locks tables in the opposite order to `vote()`; `refreshAuthorScores` can
deadlock two votes for the same author; `refreshHotScores` (`:413`) writes from a stale read.
Batch the recompute (traces, then users, then scores, each `FOR UPDATE ORDER BY id`, retry on
`40P01`); `writeHotScores` updates only `hot_score` where the vote weights are unchanged; lock
author traces in id order. Tests: `test/ranking.test.ts`.

**C11. `purgeSupersededBlobs` loads every revision.** (S) `revisions.ts:198-222`: select in SQL
(`superseded_at IS NOT NULL AND blob_deleted_at IS NULL`, limit 300, using the partial index),
best-effort delete (C4), one batched update, at most 20 batches per run. Test:
`test/infra.test.ts:49`.

**C12. Sealed secrets have no key id or context binding.** (M) `util/secret-box.ts`: new
`sb2:<kid>:<iv>:<ct>` with the context as AAD (`trace_manual_redactions:<traceId>`,
`inference_provider_keys:<keyId>`); `open` still accepts `sb1`; `SECRETS_ENCRYPTION_KEY_ID`,
`SECRETS_ENCRYPTION_OLD_KEYS`; `scripts/reseal-secrets.ts`. All services deploy before an old key is
removed. Tests: `inference.test.ts`, `revisions.test.ts`.

**I9 (replicas).** (S) `web` to 2 replicas (it is stateless: rate limits are in Postgres; W2's local
buckets become per replica). Gateway stays at 1 (in-flight cap and G7 reservations are per process).
Cost roughly doubles for web.

**I10. Sitemap.** (M) `app/sitemap.ts` with `generateSitemaps()` (chunks of 10k): published traces,
public non-hidden collections, users with a published trace, static and docs pages;
`listSitemapEntries(kind, offset, limit)` in core-server; `sitemap:` in `robots.ts`. Test: drafts,
removed, private and hidden items never appear.

**Online migrations.** When any table passes ~1M rows: `drizzle/online/*.sql`, run after the
migrator one statement per autocommit, tracked in `drizzle.__online_migrations`, invalid indexes
dropped and rebuilt; `testing.ts` strips `CONCURRENTLY` for PGlite.

---

## Migrations

All additive (new nullable or defaulted columns, new tables, new indexes); nothing is dropped.
Numbers are assigned by `pnpm --filter @traces-host/core-server db:generate` at implementation time,
in the order the PRs merge (C6's journal check enforces it).

| Phase | Contents | For |
|---|---|---|
| 1 | `inference_settings`: global hour/day caps, new-account age and limits, `anthropic_beta_allowlist` (all with `>= 0` checks where numeric); `inference_usage.estimated boolean NOT NULL DEFAULT false` | G1, G2, G3 |
| 2 | `inference_usage.request_id` + partial unique index | G5 |
| 2 | `pending_blob_deletes` | C4 |
| 2 | indexes listed in C10 | C10 |
| 2 | `deleted_clerk_users` (+ optional `users.clerk_updated_at`) | W7 |
| 2 | `reports.reporter_contact`, `reports.reporter_ip_hash` | W8 |
| 3 | `users.agent_tokens_not_before` | G9 |
| 3 | `collection_members.status`, `accepted_at` | W4 |
| 3 | `trace_revisions.title`, `risk_flags`, `input_tokens`, `output_tokens` | W1 |

Deploy order for a migration that a new gateway or web feature reads: migration (runs pre-deploy on
web) → gateway → web.

## Releases and version gates

Every release below goes through A1's flow (release PR → owner merges → owner approves the
`release` environment → CI publishes), so I5 lands before the first of them.

- **The redaction release** (Phase 1): R1–R4, R6–R12, R14, R15 ship in one CLI minor release,
  the first after 0.3.0 (0.4.0 unless something else ships first). The R-series PRs raise
  `REDACTOR_VERSION` to `redact@0.3.0` (R11 depends on it) and add their changelog lines.
  Release notes: `upload --publish --yes` now requires the name-detection model or `--no-ner`;
  every past upload re-uploads once.
- After that CLI is npm's `latest`, a follow-up PR sets `MIN_REDACTOR_VERSION` to `0.3.0` and
  `MIN_CLI_VERSION` to that CLI version. This is mandatory, because R2 and R4 are leaks in older
  clients.
- Before that, `MIN_REDACTOR_VERSION` → `0.2.0` once Phase 0 step 6 confirms npm ships it.
- Traces Code (`@traces-host/code`): a release with the R1 plugin change. `MIN_AGENT_VERSION` moves
  only if the agent must stop working without it (no gateway protocol change is planned).

## Decisions

### Decided (owner, 2026-12-02)

| # | Decision | Choice |
|---|---|---|
| 1 | Free inference during the beta | Off until G1–G3 ship |
| 2 | Interrupted requests | Bill estimated tokens; never bill a request that didn't reach the provider |
| 3 | Redaction release shape | One release with every output-changing fix; force the upgrade through minimum versions |
| 4 | `--publish` without name detection | Refused unless `--no-ner`; drafts without it stay allowed |
| 5 | `x-traces-client` on upload endpoints | Required |
| 6 | MCP server names in traces | Names on a public allowlist are kept, the rest redacted |
| 7 | Staging environment | Created (restore drills and C9's check need it) |
| 8 | Web replicas | 1 now; revisit in Phase 3 |
| 9 | Worker trace size cap | Unchanged; it must match the CLI's |
| 10 | Anonymous reports | May include an optional contact email; the Privacy page says so |
| 11 | Account deletion with traces under legal hold | Unchanged (they are deleted) unless counsel says otherwise |
| 12 | Existing collection contributors when invitations ship | Stay active |
| 13 | Releases | Release PR, owner merges, CI publishes after the owner approves the `release` environment (A1) |
| 14 | Who merges | Only the owner; agents never push to `main` or push tags (A1) |
| 15 | Plans | A `docs/plans/` file for big work, approved before code (A1) |
| 16 | Agents and production | Ask before any production or staging access, read-only included (A1) |
| 17 | Scope of the first round | Phase 1 only, as stacked PRs (one per step, each based on the previous) |
| 18 | Defaults for owner-set values | Today's behaviour (no limit, no timeout, keep everything) until the owner sets a value; where that would make a fix a no-op, the PR lists the value to fill in before merging |
| 19 | Error tracking | Built in-house: `apps/errors`, its own service, domain and Postgres, admins only (I3) |
| 20 | Tracker sign-in | traces.host is the OAuth server (authorization code + PKCE) (I3) |
| 21 | Tracker alerts | A Discord/Slack-style webhook (I3) |
| 22 | I8 (legal contact, DMCA agent) | Deferred |

### Values the owner sets

The plan makes each of these a setting, env variable or constant in one place and does not pick
the value. Each PR that introduces one asks for it in its description.

| Value | Where it lives | Notes |
|---|---|---|
| Global spend caps (per hour, per day) | Admin → Inference settings (G3) | Count credit-funded spend; the page shows the credit balance cap beside them |
| New-account age threshold, limits, and credit earning | Admin → Inference settings (G3) | An unknown GitHub account age counts as new |
| Default 5-hour and weekly usage limits | Admin → Inference settings (exists) | Enabling inference is refused while unset (G3) |
| `anthropic-beta` allowlist | Admin → Inference settings (G1) | Seed it with the values the agent actually sends, captured before G1 ships |
| Per-user gateway request rate | Admin → Inference settings (G4) | |
| Gateway token lifetime | Env (G9) | Must fit inside the token mint rate limit |
| Web and API rate limits | `RATE_LIMITS`, `IP_RATE_LIMITS` (W1, W2, W8) | |
| `maxSyncParseBytes` | `limits.ts`, env-overridable (W1) | |
| Database timeouts per service | Env (C1) | |
| Worker RAM and job concurrency | Railway service size, `WORKER_*_CONCURRENCY` (C5) | |
| Max CLI session file size | `TRACES_MAX_SESSION_MB` (R10) | |
| Device-flow API key lifetime | `DEVICE_API_KEY_TTL_DAYS` (W5) | |
| Anonymous report contact retention | Cleanup constant (W8) | Stated on the Privacy page |
| Off-site backup provider, retention, schedule | `ops/backup`, Railway (I1) | Retention is stated on the Privacy page |
| Error event retention, tracker session lifetime | `ERRORS_EVENT_RETENTION_DAYS`, `ERRORS_SESSION_TTL_HOURS` (I3) | Unset retention keeps everything |
| Uptime monitor | External (I3) | |
| Legal, abuse and security contact addresses; DMCA agent | `legal-page.tsx` (I8) | |
| Scheduled Railway plan check | Optional GitHub Action (I1) | Needs a read-only Railway token |

## Open facts to confirm

1. Are Postgres backups or PITR on in production today, and has a restore ever been tested?
2. What deleted the original bucket, and do any production rows still point at purged blobs?
3. Is `main` protected?
4. Was staging ever created?
5. How is `traces.host` attached to `web` (by hand, which port), and what does `APP_URL` resolve to
   in production?
6. What is the npm `latest` of `@traces-host/cli`, and which redactor version does it report?
7. Is the gateway live with inference enabled, and has SSE through Railway's proxy been checked?
8. What are production's default 5-hour and weekly usage limits (the credit-earning settings are
   known; these weren't on the page)?
