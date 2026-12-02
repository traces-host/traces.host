# Working on traces.host

Rules for every coding agent (Claude Code, Codex and others) and every person working in this
repo. Short on purpose: follow the links for detail. `CLAUDE.md` imports this file.

## 1. Map

A pnpm + turbo monorepo. The [README's layout table](README.md#layout) lists every app and
package.

- **Published to npm:** `@traces-host/cli` (`packages/cli`, bundles the private workspace
  packages it uses) and `@traces-host/code` (built from `apps/agent`).
- **Deployed on Railway:** `apps/web`, `apps/worker`, `apps/gateway`, `apps/errors`, defined in
  [`.railway/railway.ts`](.railway/railway.ts). Merging to `main` deploys them.
- **Docs:** public pages in `docs/` (listed in `apps/web/src/lib/docs.ts`), operations in
  [docs/DEPLOY.md](docs/DEPLOY.md), archived plans in [docs/plans](docs/plans/README.md).

## 2. Commands

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm test:perf                                   # after any redaction change; run it on its own
pnpm --filter @traces-host/web build             # what Railway builds (needs env, apps/web/.env.example)
pnpm --filter @traces-host/worker build
pnpm --filter @traces-host/gateway build
pnpm --filter @traces-host/errors build
pnpm --filter @traces-host/cli build
```

Tests run in memory (PGlite, in-memory S3 and queue). Don't start Docker, browsers or external
services unless the task asks for it.

## 3. Git and pull requests

- One task per worktree, on a branch from `origin/main` named `t3/<short-slug>`.
- Commit messages are imperative and sentence-case, like the history ("Add …", "Fix …").
- Before opening a PR, run lint, typecheck and test, and fill in
  [the PR template](.github/pull_request_template.md).
- **Never push to `main`, never merge a PR, never push tags, never force-push a branch someone
  else is using.** The owner merges.
- If `main` moved, rebase onto it before asking for review.
- Never use bare `git stash`: the stash is shared by every worktree. Use a temporary commit, or
  `git stash push -m <unique-tag>` and apply that entry by its SHA.

## 4. Plans

- Write `docs/plans/<NAME>.md` before writing code when the work:
  - spans several PRs;
  - adds a migration;
  - touches `.railway/railway.ts`, the redaction pipeline, gateway billing, auth, or the Terms
    and Privacy pages.
- A plan says what changes, in which files, the current state, tests, and what the owner must do.
- Get the owner's approval, then link the plan from each PR. Keep its status line current:
  `PROPOSED` → `APPROVED` → `IN PROGRESS (phase n)` → `IMPLEMENTED`.
- Small fixes explain themselves in the PR description.
- Plans are otherwise archival. Code comments cite them as `docs/plans/<NAME>.md §n`.
- Business values (spend caps, rate limits, timeouts, retention, vendors, contact addresses) are
  the owner's. Make them a setting or env variable, default to today's behaviour, and list them
  in the PR description. Don't pick them.

## 5. Versions and releases

Server apps aren't versioned: merging deploys them and the PR is the release note. The two npm
packages are released like this:

1. **Feature PRs never bump versions.** A user-visible change adds a line under `## Unreleased` in
   [packages/cli/CHANGELOG.md](packages/cli/CHANGELOG.md) or
   [apps/agent/CHANGELOG.md](apps/agent/CHANGELOG.md).
   - If redaction output changes, also bump `REDACTOR_VERSION` (`packages/redact/src/version.ts`)
     and `packages/redact/package.json` together. That version describes output, not a release.
   - Before 1.0: patch for fixes, minor for features or breaking changes.
2. **Release PR.** Only when the owner asks for a release: on a branch `t3/release-cli-<version>`,
   run `pnpm --filter @traces-host/cli release prepare <patch|minor|x.y.z>` (Traces Code:
   `@traces-host/agent`, branch `t3/release-code-<version>`). It bumps the version files, moves
   `Unreleased` into a dated section and runs every check with `npm publish --dry-run`. It
   publishes nothing. Commit, open the PR, and list the changelog section, the redactor version
   it ships and whether minimum versions should follow.
3. **The owner merges.** The release workflow sees the version change on `main`, waits for the
   owner's approval on the `release` environment, publishes with provenance, tags
   `cli-v<version>` / `code-v<version>` and creates the GitHub release. No agent publishes or
   tags.
4. **Minimum versions follow.** After npm's `latest` shows the release (the owner confirms or
   lets you check), open a PR raising `MIN_CLI_VERSION`, `MIN_REDACTOR_VERSION` or
   `MIN_AGENT_VERSION` in `.railway/railway.ts`. Raise one only when older clients are unsafe (a
   redaction leak) or incompatible (a protocol change), never above npm's `latest`.
5. Laptop releases (`release.mjs --local-publish`) are for emergencies, by the owner.
6. Upstream OpenCode updates (`apps/agent/scripts/update-upstream.mjs`) get their own PR, never
   mixed with features.

## 6. Database

- Generate migrations with `pnpm --filter @traces-host/core-server db:generate`. Never edit a
  migration that has been merged.
- Migrations only add things. A drop, rename, type change or `SET NOT NULL` ships one release
  after the code stops using the column, in a file marked `-- contract: <reason>`.
- If `main` gains a migration first, rebase and regenerate yours so the journal stays in order.
- How migrations run, roll back and split into expand/contract: [docs/MIGRATIONS.md](docs/MIGRATIONS.md).

## 7. Redaction

Published traces are public and permanent (CC0), so:

- Every detector change adds recall plants and false-positive cases to the corpus suites
  (`packages/redact/test/corpus`).
- Run `pnpm test:perf`.
- Bump `REDACTOR_VERSION` when output changes (section 5).
- Never weaken or remove a rule without the owner's approval.

## 8. Docs and legal

- A behaviour change updates the matching page in `docs/`. A new public page also goes in
  `apps/web/src/lib/docs.ts`.
- A change to what data is collected, stored, shared or kept updates the Privacy page, the Terms
  if affected, and `LEGAL_LAST_UPDATED`, in the same PR.

## 9. Production and secrets

- **Ask the owner before any access to production or staging, read-only included, and wait for a
  yes each time.** That covers:
  - the Railway CLI and MCP (logs, status, variables, `config plan` and `apply`, `railway ssh`);
  - the production database and bucket;
  - the Clerk dashboard;
  - `npm publish` and pushing tags.
- Never print, log or commit a secret. Set Railway variables with `railway variable set --stdin`.
- Apply Railway config only through `scripts/railway-apply.mjs`, and only after the owner says so.

## 10. Several agents at once

- Keep PRs small and single-purpose so migration numbers and the journal rarely collide.
- Don't edit files another open PR is rewriting without saying so in your PR.
- A problem you find outside your task goes in the PR description as a follow-up, not into the
  diff.
