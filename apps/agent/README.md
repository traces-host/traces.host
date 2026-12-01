# Traces Code (`traces-code`)

Traces Code is a fork of [OpenCode](https://github.com/anomalyco/opencode) V2. It ships one model provider,
traces.host, and syncs every root session (with all its subagent sessions) to traces.host after each turn. The
business logic (sign-in, gateway tokens, request signing, redaction, uploads) lives in
[`@traces-host/agent-core`](../../packages/agent-core); this directory holds only what connects it to OpenCode.

We don't keep a copy of OpenCode here. The fork is:

| Path | What it is |
| --- | --- |
| `upstream.json` | The upstream repository, the pinned commit and its version. |
| `patches/NNNN-*.patch` | Small edits to upstream files, applied in order with `git apply`. |
| `overlay/` | New files copied over the upstream tree. Today: `packages/core/src/plugin/traces/` (the TracesPlugin). |
| `scripts/` | `prepare.mjs`, `check.mjs`, `update-upstream.mjs` (Node built-ins only, no dependencies). |
| `.upstream/` | The materialized tree. Ignored by git; recreated by `prepare.mjs`. |

`prepare.mjs` also copies the agent-core bundle (`packages/agent-core/dist/agent-core.{js,d.ts}`) into
`.upstream/packages/core/src/plugin/traces/vendor/`, so the overlay imports it as `./vendor/agent-core.js`.

## What the fork changes

| Patch | Change | Why |
| --- | --- | --- |
| `0001-builtin-plugins` | `plugin/internal.ts`: comments out the models.dev, config-provider, bundled provider, dynamic provider, OpenCode Zen and web search plugins; registers `TracesPlugin` and `SessionTransfer.node`; guards `TracesPlugin` instead of `OpencodePlugin`. | traces.host is the only provider. Guarded plugins can't be disabled by repository config. The plugin needs `SessionTransfer` to export sessions. |
| `0002-app-name` | `util/global.ts`: app name `traces-code`. | Data, config, state, cache and tmp live in `…/traces-code`, apart from an OpenCode install. |
| `0003-service-port` | `cli/services/service-config.ts`: background service ports `0xC0E0`/`0xC0E1` (Windows `0x70E0`/`0x70E1`), and their test. | OpenCode uses `0xC0DE`/`0xC0DF` (`0x70DE`/`0x70DF`); both can run side by side. |
| `0004-cli-name` | `cli/script/build.ts`: binary and `OPENCODE_CLI_NAME` are `traces-code`; root command description. | The built binary is `traces-code`. Source runs keep upstream's `opencode` fallback name so upstream's CLI help tests stay valid. |
| `0005-tui-branding` | TUI logo (`traces` + `code`), terminal titles, exit hints (`traces-code -s …`), their tests. | Branding, kept to the strings people see. |
| `0006-no-models-fetch` | The server no longer fetches models.dev unless `OPENCODE_DISABLE_MODELS_FETCH=0`; `ModelsDev` defaults to the bundled snapshot. | No third-party call at startup. |
| `0007-no-autoupdate` | The updater has no release channel: no update checks, and `upgrade` says to download Traces Code from https://traces.host. `upgrade.test.ts` is skipped. | Upstream updates come from opencode.ai; we have no release channel yet. |
| `0008-vendor-typecheck` | `core/tsconfig.json` excludes `src/plugin/traces/vendor/*.js`. | The bundle is checked through its `.d.ts`; with `allowJs`, `tsc` would emit declarations for 1 MB of bundled JS and fail. |
| `0009-tests-app-dir` | Upstream tests that hardcode `…/opencode` data/config/state paths now expect `…/traces-code`. | Follows 0002. Regenerate after an upstream update (see below). |

### TracesPlugin (`overlay/packages/core/src/plugin/traces/`)

| File | Responsibility |
| --- | --- |
| `plugin.ts` | The built-in plugin (`traces.provider.traces`): acquires the core, wires everything below, refreshes the catalog in the background every 10 minutes and after each sign-in or sign-out. Startup never waits on the network. |
| `core.ts` | One agent core per process and state directory, shared by every Location's plugin instance (they share `traces-sync.json`), resumed on start and disposed when the last instance's scope closes. `TRACES_API_URL` overrides `https://traces.host`. |
| `integration.ts` | The `traces` integration: device login (`Sign in with traces.host`) and an API key method. |
| `provider.ts` | The `traces` provider from `core.gateway.catalog()`, through the anthropic-compatible package: limits, reasoning variants, vision, cost and the default model. The last catalog is cached in plugin storage. |
| `signing.ts` | `http.request` hook for the `traces` provider: points each request at the gateway's infer URL, swaps the API key for the gateway token and signs the exact body bytes. The response (and streaming) is untouched. |
| `sync.ts` | Calls `core.sync.turnEnded` when a root session's execution succeeds, fails or is interrupted, and builds the upload bundle: the root plus every descendant session, each from `SessionTransfer.export`. |
| `status.ts` | User-facing status as TUI toasts: privacy notice, synced trace URL, blocked syncs, signed out, usage at 80% and 100% with the reset time. |
| `command.ts` | `/traces [status|sync|ner on|ner off]`. |

**Status surfacing.** The server publishes `tui.toast.show` events on the session's Location, which the TUI already
renders (`packages/tui/src/app.tsx`, `event.on("tui.toast.show", …)`). Every message is also logged. Upstream has no
persistent status line a server plugin can write to, so there is no always-visible sync state; `/traces` shows it on
demand.

**NER model download.** Never silent. agent-core asks before downloading its NER model; the plugin answers yes only when
`TRACES_CODE_NER_DOWNLOAD=1` is set or the user ran `/traces ner on` (stored in plugin storage). Otherwise it answers no
and shows a one-time toast explaining how to opt in. Redaction runs without NER until then.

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

Vendoring wraps agent-core's lazy `import("onnxruntime-node")`, `import("onnxruntime-web")` and
`import("@huggingface/tokenizers")` specifiers in `String()`. Upstream bundles core with Bun (the release build and
the import-boundary tests), and Bun fails on a literal import it can't resolve; opaque, they stay runtime imports that
fail softly when the package is missing, as agent-core expects.

**Dependencies.** `.upstream` needs upstream's `node_modules` to typecheck or run tests. Rather than a second
multi-gigabyte install, `prepare.mjs` mirrors every `node_modules` of an installed upstream checkout as symlinks:
`--deps <checkout>` (defaults to `--from` when that clone has `node_modules`), or `--no-deps`. Bun's workspace links
are relative, so they resolve to `.upstream`'s own patched packages; everything else points into the source checkout.
Because `.upstream` sits inside our pnpm workspace, TypeScript would also find our root `node_modules/@types` (a newer
`@types/node`); `prepare.mjs` links upstream's copies into `.upstream/node_modules/@types` so they win. Running
`bun install` inside `.upstream` works too; mirrors are only replaced when they carry the `.traces-code-mirror` marker.

### Check

```sh
node apps/agent/scripts/check.mjs                  # bun check in every package a patch or the overlay touches
node apps/agent/scripts/check.mjs --packages core
```

Upstream's tests run from `.upstream/packages/<name>` with `bun test <files>`.

### Build (not automated here)

Releases use upstream's build script from the prepared tree. Patch 0004 already names the binary `traces-code`:

```sh
cd apps/agent/.upstream/packages/cli
OPENCODE_VERSION=0.1.0 OPENCODE_CHANNEL=latest bun script/build.ts
```

Bundling pulls the models.dev snapshot at build time unless one is cached. The NER runtimes are not bundled into the
binary, so NER is unavailable there unless agent-core changes that.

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
`check.mjs` and the affected upstream tests. `0009-tests-app-dir` is mechanical; after an upstream update, rebuild it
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
  may fetch the snapshot.
- **opencode.ai console and usage limits**: only for credentials of the `opencode` integration, which no longer
  exists.
- **Push notification relays** (`opencode-notify-relay.anomalyco.workers.dev`, `notify.dev.opencode.ai`): only when
  push notifications are set up.
- **MCP OAuth**: sends `https://opencode.ai/oauth/opencode/client.json` as client metadata to MCP servers during MCP
  sign-in.
- **Machines (experimental)**: Iroh uses n0's public relays.
- **Links and strings**: TUI links to `https://opencode.ai/docs` and upsell pages (only on user action), config and
  theme `$schema` URLs, the webfetch User-Agent, and the built-in `opencode` skill docs mention OpenCode paths.
- **Updater**: still contains the opencode.ai release URL, but every path to it is disabled (patch 0007).

Config discovery still reads `opencode.json` and `.opencode/`, so existing repositories keep working, but `provider`
and `model` settings there are ignored with the config-provider plugin removed.
