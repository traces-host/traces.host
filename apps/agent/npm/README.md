# Traces Code

Traces Code is a terminal coding agent, a fork of [OpenCode](https://github.com/anomalyco/opencode), with free
model access through [traces.host](https://traces.host). Sign in with your traces.host account and start coding;
there is no API key to bring.

```sh
npm install -g @traces-host/code
traces-code
```

Or with another package manager: `pnpm add -g @traces-host/code`, `bun add -g @traces-host/code`.
The package installs a prebuilt binary for your platform (macOS, Linux with glibc or musl, Windows; arm64 and
x64) as an optional dependency, so keep optional dependencies enabled. No install scripts run.

## Getting started

1. Run `traces-code` in a project directory.
2. Choose **Sign in with traces.host** and approve the code in your browser.
3. Ask for what you want done.

`/traces` shows your account, your usage windows and credit, and the command that uploads the current session.

## Free inference, usage and credit

Inference is free. Each account has a 5-hour and a weekly usage window, shown at
[traces.host/settings/usage](https://traces.host/settings/usage). Publishing a Traces Code session on traces.host
earns credit, which is spent before the usage windows.

## Your sessions

Traces Code never uploads anything by itself. Sessions stay on your computer until you upload one with the
[traces CLI](https://www.npmjs.com/package/@traces-host/cli), which redacts it locally first:

```sh
npx @traces-host/cli upload <session id>   # /traces prints this command for the current session
```

## Updating

Traces Code doesn't update itself yet. Update it with your package manager:

```sh
npm install -g @traces-host/code@latest
```

traces.host stops serving versions that are too old; Traces Code tells you when that happens.

## Data and config

Traces Code keeps its data, config and cache under `traces-code` directories (for example
`~/.local/share/traces-code`), apart from any OpenCode install. It still reads `opencode.json` and `.opencode/`
in your projects, but ignores their `provider` and `model` settings: traces.host is its only provider.

## Legal

Using Traces Code and traces.host means accepting the [Terms](https://traces.host/terms). See the
[Privacy notice](https://traces.host/privacy) and the [Disclaimer](https://traces.host/disclaimer): Traces Code
runs commands and edits files on your computer, and model output can be wrong.

The source is at [github.com/traces-host/traces.host](https://github.com/traces-host/traces.host/tree/main/apps/agent).
MIT licensed; see `LICENSE` and `THIRD_PARTY_NOTICES.md`.
