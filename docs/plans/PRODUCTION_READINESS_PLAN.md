# Production readiness: fixes from the 2026-12-02 follow-up audit

> Status: **IMPLEMENTED.** Approved by the owner on 2026-12-02 with every proposed decision. On 2026-12-03, at the owner's request, every runbook PR from #58 to #87 was merged in runbook order, plus #89 and #94; production config was applied and the first backup ran (see "Merge record" below). The same day the owner approved the CLI 0.4.0 and Traces Code 0.2.0 releases, and #88, #90 and #96 followed (see "Release record"). What remains are owner actions outside the repo ([Owner actions](#owner-actions)). Written from a read-only audit of `main` at `ab7c173`, after
> [BETA_READINESS_PLAN.md](BETA_READINESS_PLAN.md) Phase 1 merged (PR #56). Lint, typecheck,
> tests, `pnpm audit` and `check-railway` pass. File and line references come from `ab7c173`;
> re-check each one before editing.
>
> This plan covers only the work AGENTS.md §4 gates behind a plan: redaction, gateway billing,
> auth, Terms/Privacy, `.railway/railway.ts`, migrations. Small fixes from the same audit ship as
> separate PRs without a plan (see [Already in flight](#already-in-flight)). Business values stay
> the owner's ([§ Owner values](#owner-values)).

## Contents

- [Verdict](#verdict)
- [Already in flight](#already-in-flight)
- [R: redaction (ships in the CLI 0.4.0 release)](#r-redaction-ships-in-the-cli-040-release)
- [G: gateway (inference stays off until done)](#g-gateway-inference-stays-off-until-done)
- [W: web and auth](#w-web-and-auth)
- [L: legal and contact](#l-legal-and-contact)
- [I: Railway config and version gates](#i-railway-config-and-version-gates)
- [Promoted from BETA_READINESS_PLAN Phase 2](#promoted-from-beta_readiness_plan-phase-2)
- [Order and PRs](#order-and-prs)
- [Decisions](#decisions)
- [Owner values](#owner-values)
- [Owner actions](#owner-actions)

## Verdict

Phase 1 landed and holds up: no authorization holes, drafts stay private, no XSS path, the new
OAuth server and error tracker are sound, G1–G3, W3/W5/W6, R1–R15 and the release flow match the
plan. What still stands between `main` and inviting users:

1. **Nothing released.** Every redaction fix sits under `## Unreleased`, and the server still
   accepts `redact@0.1.0` / CLI 0.2.1 (`.railway/railway.ts:157-158`). Old CLIs publish without
   the leak fixes, permanently.
2. **Switches not flipped.** No off-site backup runs (`BACKUP_CRON_SCHEDULE = undefined`,
   `railway.ts:70`); DB timeouts are `{}` (`db/profiles.ts:33-35`); the W1/W2 limits are `null`.
3. **New leak paths.** Names in tool output never reach NER; MCP server names survive outside the
   tool name; WSL/Git Bash home paths; titles cut before redaction.
4. **No private channel** for a leak takedown or a security report (I8 deferred, W8 Phase 2).
5. **Inference money path** (only when switched on): non-stream requests billed $0; one user can
   take every provider key out of service.

## Already in flight

Small fixes from the same audit, each its own PR from `main`, no plan needed:

| PR branch | Contents |
|---|---|
| `t3/harden-observability` | Scrub Next.js's own `console.error`; flush the watchdog's fatal report; `uncaughtException`/`unhandledRejection` handlers in worker and gateway; per-service alert cap and muted services in the tracker; neutralise Markdown links in alerts; streaming body cap on `/api/errors/client` |
| `t3/web-load-hardening` | Single-flight + concurrency gate on download conversions; rate limit on server-rendered search (`/explore`, home); readiness cache; streaming cap in `parseBody`; size guard on the owner's pending-revision parse in `t/[id]` |
| `t3/harden-backup-apply` | `railway-apply.mjs` fails closed on unrecognised or destructive changes; `run.sh` refuses mass deletes, alerts on failure, pings a heartbeat, optionally dumps the tracker DB; stale apply/expiry docs |
| `t3/fix-flaky-idempotence-test` | The redaction idempotence property's SHA normaliser (failed CI on PR #56's merge; Railway waits for CI) |

---

## R: redaction (ships in the CLI 0.4.0 release)

`redact@0.3.0` has never been published (CLI 0.3.0 shipped `redact@0.2.0`), so these output
changes join it without another bump ([Decision 3](#decisions)). Each item adds recall plants and
false-positive cases to `packages/redact/test/corpus`, a changelog line under `## Unreleased` in
`packages/cli/CHANGELOG.md`, and runs `pnpm test:perf`.

**R16. Names in tool output are never checked.** (M)
- Now: NER sees `NATURAL_FIELDS` (`pipeline.ts:49-55`) and code comments inside `tool_result`/
  `tool_args` (`:299-305`), nothing else. A `psql` row `1 | Bartholomew Ferreira | …` or a GitHub
  MCP result `{"name":"Bartholomew Ferreira","company":"ClientCo"}` publishes unchanged (emails
  and addresses in the same rows are caught).
- Change:
  - New `detect/structured-names.ts`, two rules (label PERSON, medium confidence):
    - JSON: a string value under a name-like key (`name`, `full_name`, `first_name`, `last_name`,
      `display_name`, `author`, `owner`, `assignee`, `reporter`, `customer`, `contact`,
      `committer`, `user`, `username`, `login`) when the value looks like a person (2–4
      capitalised words, or one word under a `*_name`/`author` key) and isn't on the
      public allowlist (bots, `GitHub`, package and org names already allowed elsewhere). Runs on
      parsed JSON tool results and on `tool_args` keys after R2's key mapping.
    - Tables: `psql`/`mysql`/markdown/CSV output whose header row has a name-like column; redact
      that column's cells.
  - NER on tool results: after natural fields and comments, spend the remaining per-trace NER
    budget on `tool_result` text in prose-like chunks (skip code, base64, long hex/number runs).
    Budget unchanged.
- Tests: `pipeline.test.ts`, `test/pii.test.ts`; plants for JSON names, `psql` tables, CSV; false
  positives for `{"name":"lodash"}`, `package.json`, `{"name":"Build and test"}` (CI job names),
  enum-like values.

**R17. Private MCP server names survive outside the tool name.** (S) R7 redacts
`mcp__<server>__<tool>` only in the tool-name field; `megabank-internal` stays in arguments, tool
results and assistant text, which also makes the placeholder reversible. In the first pass, collect
every non-allowlisted server name and register it as a trace-wide deny term with the same
placeholder. Tests: `pipeline.test.ts`.

**R18. WSL, Git Bash and Windows user folders.** (S) With hints for `/home/owen`,
`/mnt/c/Users/OwenQ/…` and `/c/Users/OwenQ/…` survive and aren't blocked (the lookbehind in
`detect/paths.ts:15` and `verify-literal.ts:105` fails after the drive letter);
`C:\Users\Jane Doe\…` becomes `~ Doe\…`. Allow an optional `(/mnt)?/[a-z]` drive prefix; allow
spaces in Windows user folder names up to the next separator; under WSL add the Windows user (from
`/mnt/c/Users/<x>` seen in the session) to the hints. Same patterns in `verify-literal.ts`. Plants
and false positives (`/mnt/data`, `/c/Program Files`).

**R19. The title keeps part of a secret.** (S) `deriveTitle` (`format/src/derive.ts:205-217`)
cuts the raw first line to 120 characters before redaction, so `ghp_Ab3dEfGh…` no longer matches
its rule. In `redactTrace`, when the title was derived (not set by the agent), rebuild it from the
redacted messages; when it was set, scan the untruncated source and redact before truncating.
Tests: titles ending mid-token, mid-email.

**R20. Running out of NER budget doesn't block publishing.** (S) `ner_budget_exceeded` is `info`
(`pipeline.ts:578`) and `nerRequiredForPublish` (`sdk/src/core/redaction.ts:322-328`) ignores it.
Make it high severity and treat it like `ner_failed` for publish; the error message offers
`--no-ner` style opt-out (`--allow-partial-ner`) and drafts stay allowed. Batch upload: report the
blocked traces and continue with the others instead of failing the whole batch
(`cli/src/commands/upload.ts:252-253`).

**R21. Parser gaps.** (S) Gemini drops `metadata.directories[1..]` from `extraRoots`
(`parsers/gemini-cli.ts:403-411`); Claude Code's subagent and persisted-output files use the
uncapped `readTextSafe` (`claude-code.ts:284,602`), bypassing R10. Tests in `parsers/test`.

**Later (not in this round):** decimals and short integers aren't scanned or manually redactable
(`{lat: 37.77493}`; manual redaction of a non-matching string silently does nothing — report
"no match" in the UI); UNC paths and non-home drive roots; `data:…;base64,` blobs skipped by
entropy (`entropy.ts:19`); file-content placeholder labels keep the file name; `state.json`
validation failure silently resets state (`sdk/src/core/state.ts:89-90`).

## G: gateway (inference stays off until done)

Only needed before inference is switched on ([Decision 1](#decisions)). No protocol change.

**G14. Non-streaming requests can be billed $0.** (M)
- Now: with `stream:false`, upstream headers arrive only once the whole answer exists. A client
  that disconnects first is recorded at $0 (`gateway.ts:433` → `clientGone`; asserted by
  `gateway.test.ts:1221`); a header timeout (`:434-441`) fails over and records nothing, up to 4
  keys; a body-read abort after headers records `ZERO_TOKENS` (`:609-616`). A loop of maximal
  non-stream requests never trips a window or the global cap.
- Change: always stream to the upstream. For a client `stream:false`, call the upstream with
  `stream:true`, run the existing stream transforms (which meter and estimate, G2), and assemble
  the Anthropic message body in the gateway (new `translate/assemble.ts`, folding
  `content_block_*` deltas). Remove the buffered non-stream path (`readAll` /
  `MAX_UPSTREAM_JSON_BYTES`). An abort or timeout after dispatch then bills through `settleUsage`
  like a stream.
- Tests: `gateway.test.ts` — client abort during a non-stream request bills the estimate and is
  marked estimated; header timeout on a non-stream request; the assembled body matches the old
  non-stream output for text, tool use and thinking (both upstream formats); update `:1221`.

**G15. One user can take every key out of service.** (S) Any 403 marks a key invalid permanently
(`gateway.ts:470-480`); any 404 benches the route for everyone (`:495-500`). Providers return 403
for moderation and 404 for capability mismatches (unverified per provider; the fix is safe either
way). Mark a key invalid only on 401, or a 403 whose body is an authentication/permission error
type (`authentication_error`, `permission_error`, `invalid_api_key`); otherwise 403 cools the key
down briefly and fails over. Bench the route on 404 only when the body says the model is unknown;
otherwise treat it like a request error (scrubbed message to the client). Tests in
`gateway.test.ts` "routing … failover".

**G16. A zero-priced model makes every cap blind.** (S) Prices default to 0
(`inference.ts:1167-1174`). `updateModel`/`updateRoute` refuse `enabled` while the input or output
price is 0; the gateway treats a zero-priced model as unavailable and logs `error`. Tests:
`inference.test.ts`, `gateway.test.ts`.

**G17. The gateway trusts the settings row.** (S) `assertEnableable` runs only on update, so a row
already `enabled` before G3 skips the caps (`gateway.ts:248,275`). The gateway treats
"enabled, but a global cap or a default limit is unset" as disabled (`inference_disabled`, logged
once per snapshot). Test in `gateway.test.ts` "admission checks".

**G18. Upstream details leak.** (S) The OpenAI-compatible mid-stream `chunk.error.message` reaches
the agent unscrubbed (`translate/response.ts:125`); the Anthropic passthrough shows the upstream
model id in `message_start`, and (before G14) the raw non-stream body. Route both through
`sanitizeUpstreamMessage` and rewrite `message.model` to the public id. Tests in
`translate.test.ts`.

**Promoted:** G4 (admission order, body deadline, per-user rate), G5 (usage write idempotence and
spool) and G7 (reservations) from BETA_READINESS_PLAN Phase 2, unchanged, as prerequisites for
switching inference on. G9 (token revocation on ban) and G12 (third-party notice) too, if inference
is on for the beta.

## W: web and auth

**W8 (promoted from Phase 2). Anonymous reports.** As specified in
BETA_READINESS_PLAN §W8, including the migration and the Privacy page change. It becomes the private
takedown channel for someone whose data leaked ([L1](#l-legal-and-contact)).

**W10. Admin actions accept API keys and OAuth tokens.** (S) `requireAdminUser`
(`apps/web/src/server/auth.ts:163-166`) calls `requireUser()`, which accepts bearer credentials; a
stolen admin CLI token could reach admin routes. Switch it to `requireSessionUser()` plus the role
check. Test in `apps/web/test/routes/auth.test.ts`.

**W11. Generated usernames can be claimed.** (S) A GitHub user literally named `user-<id>` moves
the account holding that generated name aside (`users.ts:131-147`). New generated names use
`user_<id>` (GitHub usernames allow only letters, digits and single hyphens, so GitHub can never
vouch for one). Existing `user-<id>` rows keep their names; the rename-others update skips any row
whose username equals its own generated form, and the GitHub user gets the usual `-<suffix>`
instead. Test in `moderation-users.test.ts`.

**W12. OAuth token endpoint reads an unbounded body.** (S) `app/oauth/token/route.ts:30` uses
`req.text()`; use the streaming cap from `t3/web-load-hardening`'s `parseBody`. Test.

**W4 (promoted, before a public announcement).** Contributor consent, as in
BETA_READINESS_PLAN §W4.

## L: legal and contact

**L1 (replaces the deferred I8 for the beta).** (S code + OWNER)
- Now: the only contact is public GitHub issues (`legal-page.tsx:10`); Terms ask for private
  security reports through it (`terms/page.tsx:830-831`, `:1494-1507`); there's no `SECURITY.md`;
  the copyright section names no registered DMCA agent (`:974-976`).
- Change:
  - `SECURITY.md`: report privately through GitHub's "Report a vulnerability" (private
    vulnerability reporting, which the owner turns on), never a public issue; scope; what to
    expect.
  - Terms security text and Privacy/Terms contact sections: security → the private advisory link;
    leaked personal data or secrets → the report button on the trace, which works without an
    account (W8); public matters → issues. Constants `SECURITY_REPORT_URL`, and `LEGAL_EMAIL`
    rendered only when set.
  - Bump `LEGAL_LAST_UPDATED`.
- **OWNER:** turn on private vulnerability reporting; register a DMCA designated agent (the
  address is public) and send the details for the copyright section; optionally a domain email.

## I: Railway config and version gates

**I16. `railway.ts` follow-ups.** (S)
- Header comment (`:3-4`) says bare `railway config apply`; point it at
  `scripts/railway-apply.mjs`.
- Backup service: `BACKUP_ALERT_WEBHOOK_URL`, `BACKUP_HEARTBEAT_URL`, `ERRORS_DATABASE_URL`
  (reference to the tracker's Postgres) as added by `t3/harden-backup-apply`.
- (Moot: production's `TRACES_URL` already resolves to `https://traces.host`; keep it tied to web's public domain.) Was: `TRACES_URL` for the tracker (`:253`) follows `APP_URL` instead of web's Railway domain, so a
  Clerk session on `traces.host` works for sign-in (I7).
- [check-railway] asserts the Postgres databases and the bucket are declared, and that
  `MIN_REDACTOR_VERSION`/`MIN_CLI_VERSION` are set and ≤ the repo versions (exists) and ≥ the
  versions on npm's `latest` once known (manual input).
- Owner values become literals here once chosen: `BACKUP_CRON_SCHEDULE`, `DB_*` timeouts per
  service (a dashboard-only variable is deleted on the next apply, `DEPLOY.md:161-165`).

**I17. Version gates after the release.** (S) After CLI 0.4.0 (with `redact@0.3.0`) is npm's
`latest`: `MIN_REDACTOR_VERSION` → `0.3.0`, `MIN_CLI_VERSION` → `0.4.0` in `railway.ts`, and
`MIN_CLI_VERSION` → `0.4.0` in `packages/cli-protocol/src/index.ts:22` (Traces Code otherwise reads
a missing `nerRequiredForPublish` from CLI 0.3.0 as false and publishes without NER). Then a Traces
Code release carrying the new protocol minimum.

## Promoted from BETA_READINESS_PLAN Phase 2

Unchanged from their specs there; promoted because each is a data-handling or crash risk at beta
scale:

| Item | Why now |
|---|---|
| C4 blob-delete outbox | Removed or deleted content can linger in the bucket after a failed delete; the Privacy page promises deletion |
| C5 worker memory | One large trace can crash-loop the worker |
| C13 S3 timeouts, C14 worker pool size | Cheap; hangs otherwise |
| I11 env validation | A wrong `APP_URL` or test Clerk key in production fails silently |
| C1-search | Only if the owner leaves web's DB statement timeout unset |

Everything else in Phases 2–3 stays where it is.

## Order and PRs

Each line is its own PR from `main`, linking this plan. Lines in the same group don't touch the
same files and can go in parallel.

1. This plan.
2. **R:** R16; R17 + R18; R19 + R20 + R21 — then the **CLI 0.4.0 release PR**
   (`t3/release-cli-0.4.0`, `release prepare minor`).
3. **W/L:** W10 + W11 + W12; W8 (migration); L1 (after W8, which it links to); W4 (migration).
4. **I16** (after `t3/harden-backup-apply` merges).
5. **C:** C4 (migration), C5, C13 + C14, I11.
6. **G:** G14; G15 + G16 + G17 + G18; G4; G5 (migration); G7 — only if inference will be on.
7. After the owner publishes CLI 0.4.0: **I17** (#88), then the Traces Code 0.2.0 release (#90).

Migrations (W8, W4, C4, G5) are additive and merge one at a time, rebased so the journal stays in
order (AGENTS.md §6).

### Merge runbook (actual PRs)

Stacks merge bottom-up; after merging a PR, retarget the next one in its stack to `main` (GitHub
does it when the base branch is deleted). `main` is protected: each needs green `check` + `build`.
Four PRs add migration `0011` (#67, #72, #80) or `0012` (#74): merge one, then ask the agent to
rebase and `db:generate` the next. A red `check` on a PR without #59 is usually the redaction
idempotence flake #59 fixes; rerun the job, or rebase once #59 is in.

| Step | PRs | Notes |
|---|---|---|
| 1 | #58 plan, #59 flaky test, #89 esbuild override | Docs, test and lockfile only; #89 closes Dependabot alert #1 |
| 2 | #61 → #65 → #83 backups | Then `node scripts/railway-apply.mjs --environment production --allow=backup-volume`; first run with `railway ssh --service backup` → `traces-backup-now`; set the tracker ingest key for `backup` |
| 3 | #64 observability, #60 → #66 web load, #75 approved limits | #75 and #60 touch `http.ts`; rebase the second |
| 4 | #62 → #71 admin and bearer credentials | Admins moderate from the browser only afterwards |
| 5 | #63 worker, #68 S3 + env checks | **#68 only after `CLERK_WEBHOOK_SIGNING_SECRET` is set** (Owner actions 2) |
| 6 | #67 blob outbox (migration) | |
| 7 | #72 → #73 → #74 → #79 reports, contact, invitations (migrations) | Rebase/regenerate after #67 |
| 8 | #69 → #76 → #81 → #84 → #86 redaction, then **#87 CLI 0.4.0 release** | #86 fixes the independent review's findings. Merging #87 starts the `release` workflow, which waits for the owner's approval; npm trusted publishing must be set up first |
| 9 | After npm `latest` = 0.4.0: **#88** minimum versions (draft until then), then `node scripts/railway-apply.mjs` | Then **#90 Traces Code 0.2.0** (stacked on #88; release workflow waits for approval). `MIN_AGENT_VERSION` stays: 0.1.1 is safe against CLI 0.4.0 |
| 10 | #70 → #77 → #78 → #80 → #82 → #85 gateway (migration) | #85 fixes the independent review's findings. Before switching inference on; rebase/regenerate migration after step 7 |


### Merge record (2026-12-03)

- Merged in runbook order with merge commits. Each PR that conflicted with `main` got `main` (or
  the PR before it) merged into its branch, re-ran CI, and merged only on green. A local dry run
  of all 33 PRs went first and passed lint, typecheck, tests, `check-railway` and `db:generate`.
- Migrations were regenerated in merge order, each one byte-identical to the PR's SQL: `0011_blob_delete_outbox` (#67),
  `0012_anonymous_reports` (#72), `0013_collection_invitations` (#74),
  `0014_gateway_usage_request_id` (#80).
- `railway-apply` (production) made four changes, each passed with an explicit `--allow`, because the
  guard can't parse this CLI's plan format (follow-up below):
  - `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR=20`;
  - wait-for-CI (`checkSuites`) on `errors`;
  - created the `backup` service and `backup-volume`.
- All services deployed `main` and `/api/health` returns `{"ok":true}`.
- Follow-ups:
  - the apply guard classifies none of the real plan's changes, even a plain variable set, so its
    fixtures need refreshing from real `railway config plan --out` output;
  - Dependabot PRs #91–#93 (#93 is TypeScript 7, a major bump).

### Release record (2026-12-03)

- npm trusted publishers were created (with the owner's npm login and 2FA) for all 14 packages:
  `@traces-host/cli` on `release-cli.yml`, `@traces-host/code` and the 12 `code-<target>`
  packages on `release-agent.yml`, each bound to `traces-host/traces.host` and the `release`
  environment. npm grants both publish and stage publish; the workflows only publish.
- **CLI 0.4.0** (ships `redact@0.3.0`): the owner approved the "Release CLI" run; it published
  with provenance, tagged `cli-v0.4.0` and created the GitHub release. npm `latest` is 0.4.0.
- **#88** (I17) merged after npm showed 0.4.0. The first production plan also wanted
  `backup-volume config.region ("us-east4-eqdc4a" → null)`, which Railway flags destructive:
  the volume was declared without a region and Railway had placed it in the services' region.
  **#96** declares that region (`BACKUP_VOLUME_REGION`) so the plan leaves the volume alone.
- `railway-apply` (production) then made three changes, each passed with `--allow` (same guard
  follow-up as above): `MIN_CLI_VERSION=0.4.0` and `MIN_REDACTOR_VERSION=0.3.0` on `web`, and
  wait-for-CI on `backup`. A fresh plan reports the configuration up to date. `MIN_AGENT_VERSION`
  stays 0.1.0.
- **Traces Code 0.2.0** (#90): the owner approved the "Release Traces Code" run; `@traces-host/code`
  and all 12 platform packages are on npm at 0.2.0 with provenance, tagged `code-v0.2.0`.

## Decisions

| # | Decision | Chosen (owner, 2026-12-02) |
|---|---|---|
| 1 | Free inference at beta launch | Off. The G group and promoted G items are done before it is switched on |
| 2 | Non-stream inference | Always stream to the upstream and assemble in the gateway (G14), rather than reject `stream:false` (would break any client that uses it) |
| 3 | Redactor version for R16–R21 | Stay `redact@0.3.0`: never published, so no trace in the wild carries it |
| 4 | Security channel | GitHub private vulnerability reporting now; an email later if the owner wants one |
| 5 | Leak takedown without an account | W8's anonymous report button, promoted to this round |
| 6 | Backups (Railway schedules need Pro; no third-party storage account) | Our own long-running `backup` service on a dedicated Railway volume: daily dumps of both databases with an automatic restore check, a mirror of the bucket, rotation, SSH-able for restores. `OFFSITE_*` stays an optional second copy against losing the whole project |
| 7 | Owner values | Approved as proposed (table below), 2026-12-02 |

## Owner values

Approved 2026-12-02:

| Value | Setting |
|---|---|
| `IP_RATE_LIMITS.search`, `.collectionSearch` | burst 30, then 30/min per IP |
| `IP_RATE_LIMITS.content` | burst 120, then 2/s, plus 1 token per MiB stored |
| `IP_RATE_LIMITS.convert` | 20 per hour per IP |
| `RATE_LIMITS.traceRewrite` | 60 per hour per user |
| `MAX_SYNC_PARSE_BYTES` | 64 MiB |
| DB timeouts, web | statement 15 s, lock 5 s, idle in transaction 30 s, pool wait 10 s |
| DB timeouts, gateway | statement 5 s, lock 2 s, idle in transaction 15 s, pool wait 5 s |
| DB timeouts, worker | statement 10 min, lock 30 s, idle in transaction 5 min, pool wait 60 s |
| `ERRORS_EVENT_RETENTION_DAYS` | 30 (set in production 2026-12-02) |
| `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR` | 20; no muted services |
| `BACKUP_CRON_SCHEDULE` | `0 9 * * *` (daily 09:00 UTC) |
| `ERRORS_ALERT_WEBHOOK_URL` | Later (owner) |
| `IP_RATE_LIMITS.reportAnon` (W8) | 10 signed-out reports per day per IP |
| Anonymous report contact retention (W8) | Deleted on resolution or after 90 days |

Earlier list, for reference:

Unchanged from BETA_READINESS_PLAN [§ Values the owner sets](BETA_READINESS_PLAN.md#values-the-owner-sets),
plus:

| Value | Where | Default until set |
|---|---|---|
| Rate limits `search`, `collectionSearch`, `content`, `convert`, `traceRewrite`; `MAX_SYNC_PARSE_BYTES` | `http.ts`, `ranking/constants.ts`, env | Unlimited / 200 MB — **W1 and W2 protect nothing until set** |
| `DB_STATEMENT_TIMEOUT_MS` and friends per service | `railway.ts` literals | No timeout |
| `BACKUP_CRON_SCHEDULE`, `OFFSITE_*`, backup alert and heartbeat URLs | `railway.ts`, Railway variables | **No backup runs** |
| `ERRORS_ALERT_WEBHOOK_URL`, `ERRORS_SESSION_TTL_HOURS`, `ERRORS_EVENT_RETENTION_DAYS`, `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR`, `ERRORS_ALERT_MUTED_SERVICES` | Railway variables | No alerts / no tracker sign-in / keep everything / no alert cap |
| `BACKUP_MAX_DELETE_PERCENT` | Backup service env | 5 (safety guard) |
| R16 name-key list and table-column rule | `detect/structured-names.ts` | As listed in R16; adjust on review |

## Production facts (read-only check, 2026-12-02, with the owner's approval)

| Question | Answer |
|---|---|
| Postgres backups / PITR | **None.** No snapshots, no schedules, PITR off, on both `Postgres` and `errors-postgres`. Turning on schedules failed: backup schedules need a Railway **Pro** workspace, and this one isn't |
| Staging | Exists |
| `traces.host` | Custom domain on `web`, port 8080; web has no generated domain, so `RAILWAY_PUBLIC_DOMAIN` and `APP_URL` resolve to `https://traces.host`. The tracker's `TRACES_URL` is `https://traces.host` too (I16's `TRACES_URL` item is moot) |
| npm `latest` | `@traces-host/cli` 0.3.0, `@traces-host/code` 0.1.1 |
| Version gates in production | `MIN_CLI_VERSION` 0.2.1, `MIN_REDACTOR_VERSION` 0.1.0, `MIN_AGENT_VERSION` 0.1.0 |
| Unset | `ERRORS_ALERT_WEBHOOK_URL`, `ERRORS_EVENT_RETENTION_DAYS`, every `DB_*`, `OFFSITE_*`, `BACKUP_*`, `CLERK_OAUTH_CLIENT_ID` (so OAuth tokens are refused; device-flow API keys work) |
| Inference enabled | Unknown (stored in the database); the gateway has had no traffic since its 22:15 deploy |
| Clerk webhook | **`CLERK_WEBHOOK_SIGNING_SECRET` is unset on production web** and the logs show no `/api/webhooks/clerk` traffic: the webhook was likely never created in Clerk. Every event would fail signature checks, so Clerk-side updates and `user.deleted` never reach the database. PR #68 (I11) makes the missing key fail `/api/health`, which would block web deploys |
| Staging | The environment exists but has no deployments |

## Owner actions

Before inviting users, outside the repo:

1. ~~**Backups.**~~ **Done 2026-12-03:** the `backup` service and `backup-volume` were created
   by `railway-apply` (#83), its tracker key is set, and the first run
   (`traces-backup-now`) dumped and restore-checked both databases and mirrored the bucket. Still
   yours: a restore drill (`docs/RUNBOOK.md`), and `OFFSITE_*` if you want a copy outside Railway.
   Was: **Backups (most urgent: production has none).** Either upgrade the workspace to Railway Pro
   and turn on daily + weekly schedules for both databases (and optionally PITR), or, on the
   current plan, rely on the off-site job: create the off-site bucket (versioning on), set
   `OFFSITE_*`, pick `BACKUP_CRON_SCHEDULE`, run it once and `ops/backup/verify.mjs`. Doing both
   is best. Then one restore drill (`docs/RUNBOOK.md`).
2. ~~**Clerk webhook.**~~ **Done 2026-12-03:** the owner created the endpoint and
   `CLERK_WEBHOOK_SIGNING_SECRET` is set on production web (checked present, never printed). Still
   worth sending a test event from Clerk. Was: **Clerk webhook (before merging #68).** In the Clerk dashboard (production instance) add an
   endpoint `https://traces.host/api/webhooks/clerk` subscribed to `user.created`,
   `user.updated`, `user.deleted`; set its signing secret on web with
   `railway variable set CLERK_WEBHOOK_SIGNING_SECRET --stdin --service web --environment production`.
   Then send a test event from Clerk and check it returns 200.
3. Escrow `SECRETS_ENCRYPTION_KEY`, `AGENT_TOKEN_SECRET`, the Clerk keys and the tracker secrets
   (a restore can't open sealed data without them).
3. Pick the DB timeouts, W1/W2 limits and tracker values above.
4. ~~Branch protection, Dependabot, `release` environment, private vulnerability reporting~~
   **Done 2026-12-02** (owner-approved, applied through the GitHub API and read back): `main`
   requires a PR and the `check` and `build` jobs (admins may bypass); the `release` environment
   requires the owner's review and deploys only from `main`; private vulnerability reporting,
   secret scanning, push protection, Dependabot alerts and security fixes are on. npm trusted
   publishers for all 14 packages followed on 2026-12-03 (see "Release record").
5. DMCA designated agent registration (then fill `DMCA_AGENT` from #73).
6. Check on staging, with Railway's edge in front, that `X-Forwarded-For` is appended (not passed
   through from the client); the IP limits depend on it (`http.ts:185-197`).
7. ~~**Releases.**~~ **Done 2026-12-03:** CLI 0.4.0 and Traces Code 0.2.0 are published, #88,
   #90 and #96 are merged and the version gates are applied (see "Release record").
8. Keep inference off until the G group ships; confirm today's `enabled` flag.
