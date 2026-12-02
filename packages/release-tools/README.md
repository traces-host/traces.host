# @traces-host/release-tools

The release flow of [AGENTS.md §5](../../AGENTS.md#5-versions-and-releases), shared by the two npm packages'
release scripts: [`packages/cli/scripts/release.mjs`](../cli/scripts/release.mjs) (`@traces-host/cli`) and
[`apps/agent/scripts/release.mjs`](../../apps/agent/scripts/release.mjs) (`@traces-host/code`). Private, never
published, Node built-ins only. Each script passes an adapter (version files, checks, build, pack) to
`runRelease` in [`src/release.mjs`](src/release.mjs); the pure pieces live in [`src/lib.mjs`](src/lib.mjs).

| Mode | Who runs it | What it does |
| --- | --- | --- |
| `prepare <bump>` | an agent, for the release PR | Bumps the version files, moves the changelog's `## Unreleased` into `## <version> - <date>`, runs every check, builds, packs and runs `npm publish --dry-run`. Commits and publishes nothing; restores the files if a step fails. |
| `detect` | CI | Releases when the push changed the version and npm doesn't have it (a manual dry run always continues). |
| `pack --dir` | CI, unprivileged job | Checks, builds and packs the checkout's version into `--dir`, with `release.json` (each tarball's integrity, the commit). |
| `publish --dir` | CI, `release` environment | Requires GitHub Actions OIDC and npm ≥ 11.5.1, never calls `npm whoami`, publishes exactly the packed tarballs with `--provenance`. A version npm already has with the same integrity is skipped, so "Re-run failed jobs" finishes a partial publish; other contents stop the release. |
| `notes [version]` | CI | Prints a changelog section, for the GitHub release. |
| `--local-publish [<bump>]` | the owner, emergencies only | On `main` == `origin/main` after a fetch: bump → check, build, pack → commit + tag → publish (no provenance) → `git push --atomic origin main <tag>`. Undoes the commit and tag when nothing got published; `--resume` finishes a partial publish. |

The workflows are [`.github/workflows/release-cli.yml`](../../.github/workflows/release-cli.yml) and
[`release-agent.yml`](../../.github/workflows/release-agent.yml): `detect` → `build` (`pack`, no secrets, no OIDC)
→ `publish` (waits for approval on the `release` environment, then `publish`, tag `cli-v<version>` /
`code-v<version>` and the GitHub release). A manual run defaults to a dry run.

## One-time setup (owner)

1. **GitHub environment.** Settings → Environments → New environment `release`: required reviewer = the owner,
   "Prevent self-review" off (the owner approves runs their own merge started), deployment branches and tags =
   selected branches `main` and `t3/release-*` (the second lets a release PR's branch run a manual dry run; a
   real publish refuses anything but `main`).
   If a tag ruleset restricts creating `cli-v*` / `code-v*` tags, allow GitHub Actions to create them.
2. **npm trusted publishers.** For each package on npmjs.com → Settings → Trusted publishing → GitHub Actions:
   organization `traces-host`, repository `traces.host`, environment `release`, and the workflow file:

   | Workflow | Packages |
   | --- | --- |
   | `release-cli.yml` | `@traces-host/cli` |
   | `release-agent.yml` | `@traces-host/code`, `@traces-host/code-linux-arm64`, `@traces-host/code-linux-x64`, `@traces-host/code-linux-x64-baseline`, `@traces-host/code-linux-arm64-musl`, `@traces-host/code-linux-x64-musl`, `@traces-host/code-linux-x64-baseline-musl`, `@traces-host/code-darwin-arm64`, `@traces-host/code-darwin-x64`, `@traces-host/code-darwin-x64-baseline`, `@traces-host/code-windows-arm64`, `@traces-host/code-windows-x64`, `@traces-host/code-windows-x64-baseline` |

   Then, optionally, set each package's publishing access to "Require two-factor authentication and disallow
   tokens", so only the workflow (and a laptop with 2FA) can publish. A new platform package can't get a trusted
   publisher before it exists on npm; publish its first version once with `--local-publish` or a token.
3. **Verify** with a manual dry run of each workflow.

## Tests

`pnpm --filter @traces-host/release-tools test` runs the changelog move and version-change detection on fixtures,
the git steps on temp repos with a bare `origin`, and every mode end to end against a fake npm
(`test/fixtures/fake-npm.mjs`). Nothing touches the network.
