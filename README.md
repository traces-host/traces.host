<img src="assets/icon.svg" width="64" height="64" alt="">

# traces.host

A public library of high-quality coding-agent traces. The `traces` CLI finds local sessions from **Claude Code, Codex, Pi, OpenCode, Gemini CLI and Traces Code**, converts them to one standard format (`traces.host/v1`), redacts them on your machine, and uploads them as drafts. You review each draft on the site, publish it under **CC0**, and others can search, vote on, collect and export the traces as datasets.

> Redaction is thorough, but **use at your own risk**: review every draft before publishing.

## Layout

| Path | What |
|---|---|
| `apps/web` | Next.js 16 site + REST API (`/api/v1`), Clerk auth |
| `apps/worker` | pg-boss jobs: trace processing (validation, indexing; no redaction), exports, reputation, cleanup |
| `apps/gateway` | Inference gateway for Traces Code: signed requests, usage limits and credit, routing to admin-configured providers |
| `apps/errors` | Error tracker for admins: ingest from web, worker and gateway, grouping, webhook alerts, sign-in through traces.host ([README](apps/errors/README.md)) |
| `apps/agent` | Traces Code, our OpenCode fork: upstream pin, patches and overlay ([README](apps/agent/README.md)); published to npm as `@traces-host/code` |
| `packages/format` | `traces.host/v1` schema (zod → JSON Schema), helpers, openai-chat converter |
| `packages/parsers` | Agent adapters: claude-code, codex, pi, opencode, gemini-cli, traces-code |
| `packages/redact` | Redaction engine: identity hints, secret rules (betterleaks port), entropy, PII, paths, NER hook, verification |
| `packages/redact-ner` | Local NER backends for the CLI (bert-base-NER `small`, openai/privacy-filter `large`) via onnxruntime-node |
| `packages/pricing` | Model price list (generated from LiteLLM + models.dev) and trace cost estimates |
| `packages/core-server` | DB schema (Drizzle/Postgres), services, search, ranking, exports, storage, queue |
| `packages/api-contract` | Shared REST request/response schemas |
| `packages/cli` | `@traces-host/cli`, the `traces` command + Ink TUI |
| `packages/agent-protocol` | Shared by Traces Code and the gateway: request signing, gateway tokens, session keys, wire types |
| `packages/agent-core` | Traces Code's sign-in and gateway client, bundled into the agent |
| `scripts/` | Repo checks and ops scripts: `check-railway.ts` (offline checks on `.railway/railway.ts`, run in CI), `railway-apply.mjs` (the only way to apply that file) |
| `packages/release-tools` | The release flow for the two npm packages (release PRs, CI publishing); used by their `scripts/release.mjs` ([README](packages/release-tools/README.md)) |
| `ops/backup` | Off-site backup job (Dockerfile, `run.sh`) and the restore drill (`verify.mjs`); see [RUNBOOK](docs/RUNBOOK.md) |
| `docs/` | Public docs, served at `/docs` and combined at `/docs/llms.txt`: [GETTING_STARTED](docs/GETTING_STARTED.md), [CLI](docs/CLI.md), [REVIEWING](docs/REVIEWING.md), [REDACTION](docs/REDACTION.md), [COLLECTIONS](docs/COLLECTIONS.md), [TRACES_CODE](docs/TRACES_CODE.md), [FORMAT](docs/FORMAT.md), [API](docs/API.md). Internal: [DEPLOY](docs/DEPLOY.md), [RUNBOOK](docs/RUNBOOK.md). Past implementation plans are archived in [docs/plans](docs/plans/README.md). A new public page also needs an entry in `apps/web/src/lib/docs.ts`. |

## Development

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # everything runs in memory (PGlite, in-memory S3/queue)
pnpm test:perf                              # redaction benchmark, run on its own (timing-sensitive)
pnpm --filter @traces-host/cli build && node packages/cli/dist/index.js preview <session-id>   # offline, no login needed
pnpm --filter @traces-host/web build       # needs env vars, see apps/web/.env.example
```

Requires Node ≥ 22 (servers use Node 24) and pnpm 10.

## Contributing and releasing

Rules for agents and people, the PR flow and the release flow are in [AGENTS.md](AGENTS.md).
Changelogs: [CLI](packages/cli/CHANGELOG.md), [Traces Code](apps/agent/CHANGELOG.md).

Users install Traces Code with `npm install -g @traces-host/code` and run `traces-code`.

## Security

Report vulnerabilities privately through GitHub's [private vulnerability reporting](https://github.com/traces-host/traces.host/security/advisories/new), never in a public issue. [SECURITY.md](SECURITY.md) has the scope and what to expect. Leaked personal data or a secret in a published trace goes through the **Report** button on that trace, which works without an account.

## License

The source code is [MIT](LICENSE). Third-party code and data used in the project keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Published traces are CC0 1.0.
