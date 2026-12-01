# Getting started

traces.host is a public library of coding-agent sessions. Developers share the sessions they had with agents like Claude Code or Codex, and anyone can read them, search them, vote on them, and download them as datasets. Everything published is in the public domain (CC0), so the traces can be used for research and model training without asking permission.

This page explains how the pieces fit together and walks you through sharing your first trace. It takes about five minutes.

## How it works

A **trace** is one coding-agent session: your prompts, the agent's replies and reasoning, every tool call it made, and what those tools returned. Sharing one goes through four steps:

1. **Find.** The `traces` command-line tool looks for sessions on your computer. It reads the files that Claude Code, Codex, Pi, OpenCode, Gemini CLI and Traces Code already write. It never changes them.
2. **Redact.** Before anything leaves your machine, the CLI removes secrets, personal data and identifying paths, replacing each with a placeholder like `[REDACTED_EMAIL_1]`. Redaction runs only on your computer. The server never sees the original.
3. **Review.** The redacted trace is uploaded as a **private draft** that only you can see. You check it on the website, redact anything that was missed, and give it a title.
4. **Publish.** When you're happy with it, you publish it. It becomes public, searchable and downloadable, under CC0.

Uploads never go public on their own. Unless you explicitly ask to publish at upload time, every upload stops at the draft stage and waits for you.

> **Use at your own risk.** Redaction is thorough but automated, and it can miss things. Read every draft before you publish it. Once someone downloads a published trace, deleting it can't take their copy back.

## Before you start

You need:

- **Node.js 22 or newer.** Check with `node --version`. Reading OpenCode and Traces Code sessions needs Node's built-in SQLite, which arrived in 22.13.
- **A GitHub account.** traces.host signs you in with GitHub. There are no passwords.
- **At least one session** from a supported agent on this computer.

## Share your first trace

### 1. Sign in from the terminal

```sh
npx @traces-host/cli login
```

The CLI prints a one-time code and opens your browser. Sign in with GitHub, confirm the code matches, and approve. The terminal finishes on its own. Your login is saved in the operating system's keychain, so you only do this once per computer.

If you plan to use the CLI often, install it globally so you can type `traces` instead of `npx @traces-host/cli`:

```sh
npm install -g @traces-host/cli
```

The rest of this page assumes you did.

### 2. Pick sessions and upload

```sh
traces
```

This opens the session picker, a list of every session the CLI found, newest first. Move with the arrow keys, press `space` to select a session, and `enter` to continue. Press `p` on any session to preview what the redacted version looks like.

After you continue, the CLI redacts each selected session and shows a summary: how many values it replaced, and any **risk flags**, notes about things that deserve a closer look (for example "a `.env` file was read" or "names were found"). If redaction left something behind that looks like a real secret, that session is blocked and won't upload.

The first time you upload, the CLI shows a short disclaimer and asks you to accept it. Then choose **Private draft** (the default) and press `enter`.

When the upload finishes, the CLI prints a link to each draft.

### 3. Review the draft

Open the link, or go to [Drafts](/drafts). The review page shows the whole trace with every redaction highlighted. Use it to:

- **Step through the redactions** with `N` and `Shift+N`, and check that nothing important was hidden or left in.
- **Read the risk flags** in the sidebar.
- **Redact anything that was missed.** Select the text and click **Redact selection**. Every exact copy of that text in the trace is replaced.
- **Edit the title, description and tags**, so other people can find it.

[Reviewing and publishing](REVIEWING.md) covers the review page in detail.

### 4. Publish

Publishing needs the current [Terms of Service](/terms) accepted. If you haven't accepted them yet, the Drafts page links you to [Settings → Account](/settings/account), where you can read and accept them.

Then click **Publish…**, tick the box confirming you dedicate the trace to the public domain under CC0, and publish. The trace now has a public page at `/t/<id>`, and it shows up in [Explore](/explore).

That's it. You can unpublish or delete it later from the trace's page.

## What to do next

- **Upload more sessions the same way.** If a session keeps going after you upload it, upload it again: the CLI updates the same trace instead of creating a duplicate. See [Updating the same trace](CLI.md#updating-the-same-trace).
- **Tell the redactor about your private names.** Add your employer, clients and internal project names to the deny list so they are always removed: `traces config add deny "Acme Corp"`. See [Redaction settings](CLI.md#redaction-settings).
- **Group traces into a collection** and export it as a dataset. See [Collections and datasets](COLLECTIONS.md).
- **Try Traces Code**, a terminal coding agent with free model access. Publishing its sessions earns credit. See [Traces Code](TRACES_CODE.md).
- **Use the data.** Every trace is in one documented JSON format, whatever agent produced it. See [Trace format](FORMAT.md) and the [REST API](API.md).

## Words used in these docs

| Term | Meaning |
| --- | --- |
| Session | What an agent writes on your computer while you work with it. |
| Trace | A session converted to the traces.host format and uploaded. |
| Draft | An uploaded trace that only you can see. Every upload starts as one. |
| Published | A trace anyone can see, search and download, under CC0. |
| Placeholder | The text that replaces a redacted value, such as `[REDACTED_PERSON_1]`. |
| Risk flag | A note from the redactor about something worth checking before you publish. |
| Revision | A saved version of a trace. Re-uploads and manual redactions create new ones. |
| Collection | A named, ordered group of traces, public or private, that can be exported as a dataset. |
| Reputation | A score built from the votes your published traces receive. |
