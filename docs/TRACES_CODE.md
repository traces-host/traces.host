# Traces Code

Traces Code is a terminal coding agent with free model access through traces.host. You sign in with your traces.host account and start working; there's no API key to bring and nothing to pay. It's a fork of [OpenCode](https://github.com/anomalyco/opencode) with traces.host as its only model provider.

Your sessions stay on your computer. If you choose to share one on traces.host and publish it, you earn **credit**: extra model usage on top of your free allowance.

This page goes deeper than the [Traces Code overview](/code), which also shows the current earning rates.

## Install

```sh
npm install -g @traces-host/code
```

`pnpm add -g` and `bun add -g` work too. Prebuilt binaries cover macOS, Linux and Windows on x64 and arm64. The binary comes in as an optional dependency, so optional dependencies must be enabled in your package manager. Traces Code itself needs Node.js 18 or newer, but the [`traces` CLI](CLI.md) you use to share sessions needs Node.js 22.13 or newer.

Traces Code doesn't update itself. To update:

```sh
npm install -g @traces-host/code@latest
```

traces.host stops serving versions that are too old. When that happens, Traces Code tells you to update.

## Sign in and start

1. Open a terminal in your project and run `traces-code`.
2. Run `/connect` and choose **traces.host**, then **Sign in with traces.host**.
3. Traces Code shows a link and a code. Open the link, sign in to traces.host with GitHub, check the code and approve. The code is valid for 15 minutes.
4. Pick a model and ask for what you want done. Traces Code reads your code, runs commands and edits files, like OpenCode.

Approving creates an API key named "Traces Code (…)" on your account. It's stored in Traces Code's own credential store on your computer and expires after a period traces.host sets (currently 90 days); after that, run `/connect` again to sign in. You can revoke it sooner at any time at [Settings → CLI & API tokens](/settings/tokens). On a machine without a browser, choose **traces.host API key** instead and paste a key you created on that page.

### Using it next to OpenCode

Traces Code keeps everything apart from any OpenCode install: its data, config and cache live in `traces-code` folders (for example `~/.local/share/traces-code`), and its background service uses different ports. You can run both at the same time.

It still reads `opencode.json` and `.opencode/` in your projects, so your agents, commands and MCP servers carry over, but it ignores their `provider` and `model` settings. Models only come from traces.host.

### What's different from OpenCode

- **One provider.** traces.host chooses the available models and the providers behind them, and can change them at any time. You can't add your own API key or another provider.
- **No web search.** The web search tool isn't available. Fetching a specific URL still works, and runs from your computer.
- **No provider-side extras.** traces.host only forwards what Traces Code needs for a model request. Tools that would run on the provider's side (web search, code execution, MCP connectors), priced options such as fast mode or longer cache lifetimes, and unknown request fields are removed, and a response can't be longer than the model's output limit.
- **No telemetry added.** Traces Code doesn't upload your sessions or code by itself. Only model requests go through traces.host, and a session is shared only when you run `/traces upload` or `/traces publish`. Commands, file access, URL fetches and MCP traffic run on your computer.

## Your usage

Inference is free, within two usage windows that keep things fair for everyone:

- a **5-hour** window, and
- a **weekly** window.

Usage is measured in US dollars of model cost, at the prices traces.host sets for each model. A window starts with your first request after the previous window ended. When you reach a window's limit, requests are refused until it resets, unless you have enough credit (see [Spending and expiry](#spending-and-expiry)). Requests still running count toward a window at the most they could cost until they finish, and a request is refused when the most it could cost doesn't fit in what is left of the window. There's also a limit on how many requests can run at once.

New accounts can have lower window limits. traces.host may treat an account as new when its GitHub account is younger than an age traces.host sets, or when it doesn't know the GitHub account's age. `/traces` and Settings → Usage show the limits that apply to you.

traces.host also caps how much free inference everyone together can use in an hour or a day, counting requests still running at the most they could cost. If that cap is reached, free inference pauses for everyone, credit included, until enough of the window has passed.

A request counts the tokens the provider reports. If it ends before the provider reports them (you stop it mid-answer, the connection drops, or the provider fails partway), traces.host counts an estimate instead: about one token per four characters of the request (images count a fixed amount) and one per three bytes of the answer you received. Reported counts are used wherever the provider sent them. A request that never reached a provider isn't counted.

You can check your usage in two places:

- **`/traces`** inside Traces Code shows who you're signed in as, how much of each window you've used and when it resets, your credit, and how to share the current session.
- **[Settings → Usage](/settings/usage)** on the website shows the same windows, your credit balance and history, and your requests, tokens and cost by model for the last 7 days.

Traces Code also warns you with a notice when you've used 80% of a window, and again at 100%.

traces.host stores only token counts and costs for inference, never your prompts or the model's responses. See [What traces.host sees](#what-traceshost-sees).

## Earning credit

Publishing a Traces Code session on traces.host earns credit. Credit pays for model usage before your usage windows do, so it lets you keep working after you hit a limit.

### How much you earn

A published session earns two amounts, added together:

- an amount per million **input** tokens (uncached input only), and
- an amount per million **output** tokens (reasoning included).

Tokens read from or written to the prompt cache don't count. Subagent tokens do. Only tokens that traces.host actually served for that session count: the lower of the trace's own count and traces.host's records is used. Estimated tokens (see [Your usage](#your-usage)) never count.

traces.host sets the rates and three limits:

- **Per session:** the most one published session can earn in total.
- **Per week:** the most you can earn in any 7 days.
- **Balance:** new credit stops being added once your balance reaches this amount.

New accounts (see [Your usage](#your-usage)) can earn a smaller share of these amounts, or none. When they do, the Traces Code page says so.

The current rates and limits are on the [Traces Code page](/code#earn). Earning can also be turned off, in which case that page says so.

The publish dialog shows roughly how much credit a session will earn before you confirm.

### What earns and what doesn't

- **Earns:** publishing a draft, and publishing an update to a published session. An update only earns for the new tokens since the last time the session earned.
- **Doesn't earn:** sessions from other agents, sessions from another account, and sessions whose usage records traces.host no longer has (usage totals are kept for 180 days after a session's last request).
- **Doesn't earn twice:** republishing, or deleting a trace and uploading the session again, earns nothing for tokens already paid for.

Credit is tied to your account, so sign in to the `traces` CLI with the **same traces.host account** you use in Traces Code.

### Spending and expiry

- Credit is used before your usage windows, soonest-expiring first. A request paid entirely from credit doesn't count toward your windows.
- To start a request after a window's limit is reached, your credit has to cover the most that request could cost (its prompt plus its maximum output, at the model's prices), on top of any requests still running. A smaller balance is still used, but only while the window has room.
- Credit expires **30 days** after it's granted.
- Credit has no cash value, can't be transferred, and is lost if you delete your account.

### Taking credit back

Credit is a reward for sharing, so taking a session back takes some of the credit back:

| Action | Credit taken back |
| --- | --- |
| Unpublish | 5% of what the session earned, each time you unpublish |
| Delete | 50% of what the session earned |
| Removed by a moderator | All of it |

The total taken back never exceeds what the session earned. The unpublish and delete dialogs show the amount before you confirm.

If you've already spent the credit, what can't be taken from your balance becomes **debt**. Debt is repaid from credit you earn later, before you can use that credit. It isn't money you owe, it never affects your usage windows, and traces.host may adjust or cancel it.

traces.host records credit activity and flags unusual patterns for review, such as repeatedly unpublishing credited sessions. A flag doesn't change your access on its own. See the [Privacy notice](/privacy) and the [Terms](/terms).

## Sharing a session

Traces Code never uploads anything by itself. To share the session you're in, run one of these inside it:

- **`/traces upload`** uploads it as a private draft that only you can see.
- **`/traces publish`** publishes it under CC0-1.0, which is what earns credit.

Both run the [`traces` CLI](CLI.md) installed on your computer, which redacts the session there before anything is sent. Install it once (it needs Node.js 22.13 or newer; Traces Code needs CLI 0.4.0 or newer and tells you to update an older one):

```sh
npm install -g @traces-host/cli
```

Then Traces Code walks you through the rest with a few questions:

1. **Sign in.** If the CLI isn't signed in yet, you get a link and a code to sign in to traces.host. Sign in to the same account you use in Traces Code; uploads from another account work but don't earn credit, and the review warns you about it.
2. **Name detector.** If your redaction settings use the name detector and it isn't downloaded yet, you're asked before it downloads.
3. **Review.** The CLI redacts the session and you see what it replaced and any risk flags. Choose **Private draft** or **Publish now**. The first time, you also accept the disclaimer. A session where a likely secret survived redaction is blocked and never uploaded.
4. **Publish.** Publishing asks you to confirm CC0-1.0, and to accept the Terms if you haven't accepted the current version. If the name detector didn't run on the session (it isn't downloaded, you declined it, or it can't run on your computer), you choose first: download it and redact again, publish without name detection, or upload a private draft instead. If the session has more text than the name detector scans (about 2 MB), you choose between publishing anyway and a private draft.
5. **Done.** A notice shows the link to the draft or the published page.

Nothing is uploaded until you've answered. Closing a question cancels the upload. The CLI uses its own sign-in and its own redaction settings (`redact.toml`), so `/traces upload` and `traces upload` in a terminal redact the same way. If the CLI isn't on your `PATH`, set `TRACES_CLI_PATH` to it.

You can also upload from a terminal: run `/traces` to see the exact `traces upload` command for the session you're in, or run `traces` and pick it from the list.

- A session and all its subagents upload as **one trace**.
- A session that is still running uploads as of its last finished step. Upload it again later to update the same trace.
- If the session hasn't changed since you last uploaded it, you get the existing link instead. Publishing a session you only uploaded as a draft uploads it again to publish it.
- A private draft is visible only to you. Review it, then publish to earn credit. See [Reviewing and publishing](REVIEWING.md).

## What traces.host sees

When you use Traces Code, your requests go to traces.host's inference gateway and on to model providers chosen by traces.host. The gateway:

- **does not store** your prompts or the model's responses;
- **does not redact** them either: redaction only happens when you upload a session with the CLI;
- doesn't add your username, account id or IP address to requests it sends to providers. Providers handle request content under their own terms.

traces.host keeps, for each request, usage records: the model, provider, token counts, cost, how much credit paid for it, and a one-way hash of the session id (the same hash an upload of that session carries, which is how credit is matched). Per-request records are kept for 90 days and per-session totals for 180 days. The [Privacy notice](/privacy) has the full list and retention periods.

## Troubleshooting

**"Sign in to traces.host to use Traces Code."** Run `/connect` and choose traces.host.

**"5-hour usage limit reached" or "Weekly usage limit reached".** You've used that window's allowance. Run `/traces` to see when it resets. Publishing a Traces Code session earns credit you can use in the meantime.

**"At most N requests can run at once".** Too many requests are running in parallel, often from several subagents. Wait for some to finish.

**"No capacity for this model right now" or "The model provider failed".** A temporary provider problem. Try again shortly, or pick another model.

**"Free inference is switched off right now".** traces.host has paused free inference. Traces Code tells you when it's available again.

**"Free inference is paused right now".** Everyone's free inference together reached traces.host's hourly or daily cap. It resumes on its own as the window moves on. Try again later.

**"Request timestamp is too far from server time".** Requests are signed with the current time. Fix your computer's clock.

**"Traces Code … or newer is required".** Update with `npm install -g @traces-host/code@latest`.

**"no Traces Code binary is installed".** Your package manager skipped optional dependencies. Reinstall with them enabled.

**My published session didn't earn credit.** Check that it was recorded by Traces Code (not another agent), that the CLI is signed in to the same account as Traces Code, that the session was used within the last 180 days, and that earning is on at [the Traces Code page](/code#earn). Your credit history is on [Settings → Usage](/settings/usage).
