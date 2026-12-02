# Traces Code (`traces-code`)

Traces Code is a fork of [OpenCode](https://github.com/anomalyco/opencode) V2. It ships one model provider,
traces.host. The business logic (sign-in, gateway tokens, request signing, usage and credit) lives in
[`@traces-host/agent-core`](../../packages/agent-core); this directory holds only what connects it to OpenCode.

Traces Code never uploads anything. Users upload its sessions with the traces CLI, like any other agent's: the CLI
reads them from Traces Code's local database (see "Sessions and the traces CLI" below).

We don't keep a copy of OpenCode here. The fork is:

| Path | What it is |
| --- | --- |
| `upstream.json` | The upstream repository, the pinned commit and its version. |
| `patches/NNNN-*.patch` | Small edits to upstream files, applied in order with `git apply`. |
| `overlay/` | New files copied over the upstream tree. Today: `packages/core/src/plugin/traces/` (the TracesPlugin). |
| `scripts/` | `prepare.mjs`, `check.mjs`, `update-upstream.mjs`, `session-schema.mjs`, `release.mjs` and `npm-packages.mjs` (Node built-ins only, no dependencies). |
| `npm/` | What the published `@traces-host/code` package carries besides the binaries: the `traces-code` launcher, its README and third-party notices. |
| `test/` | `node --test` tests for the npm packaging and the launcher (`pnpm --filter @traces-host/agent test`). |
| `.upstream/` | The materialized tree. Ignored by git; recreated by `prepare.mjs`. |

`prepare.mjs` also copies the agent-core bundle (`packages/agent-core/dist/agent-core.{js,d.ts}`) into
`.upstream/packages/core/src/plugin/traces/vendor/`, so the overlay imports it as `./vendor/agent-core.js`.

## What the fork changes

| Patch | Change | Why |
| --- | --- | --- |
| `0001-builtin-plugins` | `plugin/internal.ts`: comments out the models.dev, config-provider, bundled provider, dynamic provider, OpenCode Zen and web search provider plugins, and the `websearch` tool; registers `TracesPlugin`; guards `TracesPlugin` instead of `OpencodePlugin`. `location-layer.test.ts` no longer expects `websearch` among the built-in tools. | traces.host is the only provider. Searches would go to a third-party search provider rather than through the gateway, so the tool is not offered (even to a plugin that adds a search provider). `webfetch` stays. Guarded plugins can't be disabled by repository config. |
| `0002-app-name` | `util/global.ts`: app name `traces-code`. | Data, config, state, cache and tmp live in `…/traces-code`, apart from an OpenCode install. |
| `0003-service-port` | `cli/services/service-config.ts`: background service ports `0xC0E0`/`0xC0E1` (Windows `0x70E0`/`0x70E1`), and their test. | OpenCode uses `0xC0DE`/`0xC0DF` (`0x70DE`/`0x70DF`); both can run side by side. |
| `0004-cli-name` | `cli/script/build.ts`: binary and `OPENCODE_CLI_NAME` are `traces-code`; root command description. | The built binary is `traces-code`. Source runs keep upstream's `opencode` fallback name so upstream's CLI help tests stay valid. |
| `0005-tui-branding` | TUI logo (`traces` + `code`), terminal titles, exit hints (`traces-code -s …`), their tests. | Branding, kept to the strings people see. |
| `0006-no-models-fetch` | The server no longer fetches models.dev unless `OPENCODE_DISABLE_MODELS_FETCH=0`; `ModelsDev` defaults to the bundled snapshot. | No third-party call at startup. |
| `0007-no-autoupdate` | The updater is switched off: no update checks, and `upgrade` says to update with `npm install -g @traces-host/code@latest`. `upgrade.test.ts` is skipped. | Upstream updates come from opencode.ai. Traces Code ships on npm, but the updater isn't wired to it yet. |
| `0008-vendor-typecheck` | `core/tsconfig.json` excludes `src/plugin/traces/vendor/*.js`. | The bundle is checked through its `.d.ts`; with `allowJs`, `tsc` would emit declarations for the bundled JS and fail. |
| `0009-tests-app-dir` | Upstream tests that hardcode `…/opencode` data/config/state paths now expect `…/traces-code`. | Follows 0002. Regenerate after an upstream update (see below). |

### TracesPlugin (`overlay/packages/core/src/plugin/traces/`)

| File | Responsibility |
| --- | --- |
| `plugin.ts` | The built-in plugin (`traces.provider.traces`): acquires the core, wires everything below, refreshes the catalog in the background every 10 minutes and after each sign-in or sign-out. Startup never waits on the network. |
| `core.ts` | One agent core per process, shared by every Location's plugin instance and dropped when the last instance's scope closes. `TRACES_API_URL` overrides `https://traces.host`. |
| `integration.ts` | The `traces` integration: device login (`Sign in with traces.host`) and an API key method. |
| `provider.ts` | The `traces` provider from `core.gateway.catalog()`, through the anthropic-compatible package: limits, reasoning variants, vision, cost and the default model. The last catalog is cached in plugin storage. |
| `signing.ts` | `http.request` hook for the `traces` provider: points each request at the gateway's infer URL, swaps the API key for the gateway token and signs the exact body bytes with the request's root session (a subagent's requests carry its root's id; `SessionRoots` in agent-core walks `parentID` and caches the answer). The response (and streaming) is untouched. |
| `status.ts` | User-facing status as TUI toasts: inference switched off or back on, usage at 80% and 100% of a window with the reset time, "Using credit ($X left)" (at most once per session an hour) and "Credit used up". Usage is checked after a root session's turn, at most once a minute. |
| `command.ts` | `/traces`: the account, the 5-hour and weekly windows, credit, and how to share the session (`/traces upload`, `/traces publish`, or the `traces upload <root session>` command). `/traces upload` and `/traces publish` hand off to `upload.ts` and return at once; `/traces help` lists the subcommands. |
| `cli.ts` | Finds the user's installed traces CLI (`TRACES_CLI_PATH`, else `traces` on `PATH`) and starts `traces rpc --api <TracesCore.apiUrl>` with upstream's `AppProcess` spawner, as agent-core's `LineTransport`: stdin from a queue, stdout lines into a `LineQueue`, the last 20 stderr lines kept for errors. Closing the scope sends `shutdown`, waits up to 2 s, then kills the child. |
| `upload.ts` | One upload or publish, forked into the plugin's scope (one at a time per root session): connect, sign the CLI in if needed (device link in a form, compared with the agent's account), offer the NER model download, `prepare` the root session, then a review form (draft or publish, the disclaimer the first time, CC0 when publishing) and a Terms form when publishing needs one, and `upload` with throttled progress toasts. Consent RPCs are sent only for answers the user gave. The CLI redacts; Traces Code never sees the trace. |

**Status surfacing.** The server publishes `tui.toast.show` events on the session's Location, which the TUI already
renders (`packages/tui/src/app.tsx`, `event.on("tui.toast.show", …)`). Every message is also logged. Upstream has no
persistent status line a server plugin can write to; `/traces` shows the account on demand.

**Credit notices.** Credit is spent before the usage windows, so the plugin compares the balance with the one it saw at
the previous check: lower means turns were paid from credit. The first check after startup or a sign-in only records
the balance, so the first notice can come one turn late.

## Sessions and the traces CLI

The CLI's `traces-code` adapter (`packages/parsers/src/adapters/traces-code.ts`) reads sessions from Traces Code's
database, read-only: `<XDG data>/traces-code/opencode.db` (or `opencode-<channel>.db`; `XDG_DATA_HOME` defaults to
`~/.local/share` on every platform, as upstream's). It reads the `session_v2`, `session_message` and `session_part`
tables the way upstream's session export does, skipping messages still in progress, so a running session (WAL mode)
uploads as of its last finished step. A root session and all its subagents are one trace whose `sourceKeyHash` is
`sha256("traces-code:" + rootSessionId)`, the same key `signing.ts` sends as `x-tc-session`; credit for a published
trace joins on it.

`/traces upload` and `/traces publish` drive the same CLI through `traces rpc` (JSON-RPC over stdio, types in
[`@traces-host/cli-protocol`](../../packages/cli-protocol)), with the client in agent-core's `src/cli/`. The fork never
parses, redacts or uploads a session itself, and it doesn't pass its own API key to the CLI: the CLI uses its own
sign-in.

`fixtures/traces-code/schema.sql` pins those tables' `CREATE` statements (from upstream's
`packages/core/src/database/schema.gen.ts`) and a hash of `packages/schema/src/session-message.ts`, the message shapes
stored in them. The adapter's tests build their database from it. `check.mjs` fails, and `update-upstream.mjs` warns,
when the prepared tree no longer matches: review the adapter against upstream's change, then re-pin with
`node apps/agent/scripts/session-schema.mjs --write`.

## Usage

Requirements: git and Node 22+. Typechecking and upstream tooling also need [Bun](https://bun.sh) (the version pinned in
upstream's `package.json`), on `PATH` or as `BUN=/path/to/bun`.

### Prepare

```sh
node apps/agent/scripts/prepare.mjs                      # fetch the pinned commit from GitHub
node apps/agent/scripts/prepare.mjs --from ~/src/opencode # or share objects with a local clone (no network)
```

Each run checks out the pin cleanly (`reset --hard`, `clean -fd`), applies the patches in order (stopping at the first
that doesn't apply and naming it), copies the overlay and vendors agent-core, building it with
`pnpm --filter @traces-host/agent-core build` when `dist` is missing or older than its sources. Re-running is safe.

Options: `--agent-core-dist <dir>` vendors from another directory, `--skip-agent-core` skips vendoring, `--keep-going`
reports every failing patch.

The agent-core bundle imports nothing at runtime but Node built-ins (its `tsdown.config.ts` enforces this), so it needs
nothing from `node_modules` in a compiled binary. `prepare.mjs` rebuilds it only when agent-core's own sources change.
After editing a package it bundles (agent-protocol, api-contract or cli-protocol), run `pnpm --filter @traces-host/agent-core build`
first.

**Dependencies.** `.upstream` needs upstream's `node_modules` to typecheck or run tests. Rather than a second
multi-gigabyte install, `prepare.mjs` mirrors every `node_modules` of an installed upstream checkout as symlinks:
`--deps <checkout>` (defaults to `--from` when that clone has `node_modules`), or `--no-deps`. Bun's workspace links
are relative, so they resolve to `.upstream`'s own patched packages; everything else points into the source checkout.
Because `.upstream` sits inside our pnpm workspace, TypeScript would also find our root `node_modules/@types` (a newer
`@types/node` without exports upstream imports); `prepare.mjs --deps` and `check.mjs` link upstream's copies into
`.upstream/node_modules/@types` so they win. Running `bun install` inside `.upstream` works too (it keeps those links);
mirrors are only replaced when they carry the `.traces-code-mirror` marker.

### Check

```sh
node apps/agent/scripts/check.mjs                  # bun check in every package a patch or the overlay touches
node apps/agent/scripts/check.mjs --packages core
```

It also compares upstream's session tables with the pinned schema (see "Sessions and the traces CLI").

Upstream's tests run from `.upstream/packages/<name>` with `bun test <files>`.

### Release to npm

Traces Code is published to npmjs as [`@traces-host/code`](https://www.npmjs.com/package/@traces-host/code), the way
upstream ships OpenCode:

| Package | Contents |
| --- | --- |
| `@traces-host/code` | The `traces-code` command: `npm/launcher.cjs`, a Node script that finds the installed platform package and runs its binary (stdio, arguments, signals and exit status pass through). It depends on every platform package as an exact-version optional dependency and has no install scripts, so it works where package managers block them. `TRACES_CODE_BIN_PATH` runs another binary. |
| `@traces-host/code-<target>` | One per upstream build target (12: darwin, linux and windows on arm64 and x64, plus x64 `-baseline` builds for CPUs without AVX2 and linux `-musl` builds), restricted with `os`/`cpu` so npm installs only the matching ones. Each holds `bin/traces-code[.exe]`. |

Every package carries our MIT license followed by OpenCode's. The version lives in `apps/agent/package.json`; the
binary reports it (`traces-code --version`, the `traces-code/<version>` client header the gateway gates on).

Releases follow [AGENTS.md §5](../../AGENTS.md#5-versions-and-releases): feature PRs add a line under `## Unreleased`
in [CHANGELOG.md](CHANGELOG.md); a release PR prepares the version; after the owner merges it,
[`.github/workflows/release-agent.yml`](../../.github/workflows/release-agent.yml) publishes once the owner approves
the `release` environment. The shared flow is in [`packages/release-tools`](../../packages/release-tools/README.md).

```sh
pnpm --filter @traces-host/agent release prepare <patch|minor|x.y.z>  # the release PR, on t3/release-code-<version>
pnpm --filter @traces-host/agent release --help
```

`prepare` bumps `apps/agent/package.json`, moves the changelog's Unreleased section into `## <version> - <date>`,
lints and tests `apps/agent` and agent-core, prepares the tree, runs `bun install --frozen-lockfile` in it, runs
`check.mjs`, then builds all 12 targets with upstream's `packages/cli/script/build.ts` (`OPENCODE_VERSION=<version>`,
`OPENCODE_CHANNEL=latest`, or `next` for prereleases; both keep sessions in `opencode.db`, where the traces CLI reads
them). It smoke-tests this machine's binary, packs and inspects every tarball and runs `npm publish --dry-run` on
each. It commits and publishes nothing, and restores the version and changelog if a step fails. `--skip-build`
reuses an existing build of that version; `--from <clone>` fetches the pinned commit from a local clone.

The workflow does the same on `ubuntu-latest` (bun from upstream's `packageManager`, the linux-x64 smoke test), then
publishes the platform packages before `@traces-host/code` with provenance through npm trusted publishing, tags
`code-v<version>` and creates the GitHub release from the changelog. If publishing stops part-way, "Re-run failed
jobs" publishes the rest from the same tarballs. A manual run (Actions → Release Traces Code) defaults to a dry run.

Emergencies only, by the owner: `release --local-publish [<bump>]` publishes from a laptop on `main` (bump, build,
commit and tag, publish without provenance, `git push --atomic origin main code-v<version>`; `--resume
--skip-build` finishes a partial publish).

Building needs bun at upstream's version (on `PATH`, at `~/.bun/bin/bun` or as `BUN=`), several GB of disk, and the
network for `bun install`. The build uses a real install in `.upstream`: node_modules mirrors made by `prepare.mjs
--deps` are deleted first (they're symlinks into another checkout, which `bun install` would write into); run
`prepare.mjs --deps` again afterwards if you want them back.

To stop older versions from working, raise `MIN_AGENT_VERSION` in `.railway/railway.ts` and deploy (see
`docs/DEPLOY.md`), only after the CI publish succeeds and npm's `latest` shows the release. It is `0.1.0`, the first
npm release, so source runs (`0.0.0-local`) only work against a local stack.

Builds bundle upstream's committed models.dev snapshot; `OPENCODE_MODELS_SNAPSHOT=<api.json>` bundles another.

### Update upstream

```sh
node apps/agent/scripts/update-upstream.mjs                        # tip of upstream dev
node apps/agent/scripts/update-upstream.mjs <commit> --from ~/src/opencode
node apps/agent/scripts/update-upstream.mjs --dry-run
```

It re-prepares at the new commit trying every patch, reports the ones that no longer apply and updates
`upstream.json` only when all apply (`--force` writes it anyway). To fix a failed patch, redo the change in
`.upstream` (the other patches are applied), then regenerate it from the files it touches:

```sh
git -C apps/agent/.upstream diff -- <files> > apps/agent/patches/NNNN-name.patch
```

Patches apply in order, so regenerate a later patch against the tree with the earlier ones applied. Then run
`check.mjs` and the affected upstream tests. If upstream changed the session tables or message shapes, `check.mjs`
fails until the traces CLI's adapter is reviewed and the schema re-pinned (see "Sessions and the traces CLI"). `0009-tests-app-dir` is mechanical; after an upstream update, rebuild it
from the files upstream's tests use with:

```sh
perl -pi -e 's/((?:"\.?(?:share|state|config|data|cache)"|env\.XDG_\w+|os\.tmpdir\(\))), "opencode"/$1, "traces-code"/g' <test files>
```

(leave `packages/util/test/global-roots.test.ts` alone: it passes `"opencode"` to `roots()` explicitly.)

## Maintenance rules

- New code goes in `overlay/`, never in a patch.
- Patches stay tiny and focused: one concern each, the smallest edit that works. Comment upstream code out rather than
  deleting it, with a `traces-code:` comment, so conflicts stay readable.
- When the plugin API can't do something, prefer the least invasive patch and explain it in this README.
- Overlay code follows upstream's style (Prettier with `semi: false`, `printWidth: 120`; oxlint clean). Our Biome config
  ignores `overlay/`.
- Don't edit `.upstream` by hand except to regenerate a patch; `prepare.mjs` wipes it.

## Remaining upstream network touchpoints

None of these run at startup:

- **models.dev**: off by default (patch 0006); `OPENCODE_DISABLE_MODELS_FETCH=0` turns it back on. The release build
  bundles upstream's committed snapshot and fetches nothing.
- **opencode.ai console and usage limits**: only for credentials of the `opencode` integration, which no longer
  exists.
- **Push notification relays** (`opencode-notify-relay.anomalyco.workers.dev`, `notify.dev.opencode.ai`): only when
  push notifications are set up.
- **MCP OAuth**: sends `https://opencode.ai/oauth/opencode/client.json` as client metadata to MCP servers during MCP
  sign-in.
- **Machines (experimental)**: Iroh uses n0's public relays.
- **Links and strings**: TUI links to `https://opencode.ai/docs` and upsell pages (only on user action), config and
  theme `$schema` URLs, the webfetch User-Agent, and the built-in `opencode` skill docs mention OpenCode paths.
- **Updater**: still contains the opencode.ai release URL, but every path to it is disabled (patch 0007); updates
  come from npm (`npm install -g @traces-host/code@latest`).

Config discovery still reads `opencode.json` and `.opencode/`, so existing repositories keep working, but `provider`
and `model` settings there are ignored with the config-provider plugin removed.
