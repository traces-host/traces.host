# Quality estimates

Every trace on traces.host has a **quality** score from 0 to 1. Votes decide it in the end. Before anyone has voted, traces.host also reads the trace itself and estimates how useful it is likely to be. This page explains that **content estimate**: what it looks at, how it feeds into quality, and what it can't do.

The estimate comes from `@traces-host/quality` (`packages/quality`). It is computed when a trace is processed, again when you edit its title or redact text, and by a daily job whenever the scorer changes. The CLI shows the same estimate before you upload (`traces preview`).

## How it fits into the quality score

Quality is a Bayesian average of weighted votes:

```
quality = (U + 4·p0) / (U + D + 4)
```

`U` and `D` are the summed weights of up- and down-votes, and `p0` is the starting value before any votes. `p0` comes from the author's reputation, and can be blended with the content estimate:

```
β_eff = β · confidence
p0    = clamp((1 − β_eff)·authorPrior + β_eff·contentScore, 0.15, 0.85)
```

- `contentScore` is between 0.05 and 0.95. 0.5 means "no evidence either way".
- `confidence` is the share of signals that could actually be measured on this trace. When little could be measured, the estimate barely moves `p0`.
- `β` is `RANKING.content.beta` in `packages/core-server/src/ranking/constants.ts`.

**Current setting: β = 0 (shadow mode).** Estimates are computed, stored, and shown on trace pages and in the CLI, but they don't change ranking yet. They will be switched on once they have been checked against real vote outcomes.

When β is raised, these limits apply:

- The content estimate only changes the starting point. A few weighted votes outweigh it.
- It never changes anyone's reputation. Reputation comes only from votes.
- It can never hide a trace on its own. Hiding still needs quality < 0.3 **and** at least 5 weighted votes.
- Search, export presets and `minQuality` filters use the blended quality.

## Signals

Each signal produces a value between −1 and 1. The values are multiplied by their weights, summed, and passed through a logistic function. A signal that can't be measured on a given trace is skipped and lowers the confidence instead. It never counts as a penalty.

| Signal | Weight | Looks at |
| --- | --- | --- |
| Checked its work | 1.2 | After the last code edit, did a test, build, type check or lint run, and did it pass? Edited code with no check at all: −0.4. |
| Final state | 1.0 | Does the last working part of the session end with checks or commands still failing? |
| Recovered from errors | 0.3 | Failures followed later by a success of the same kind (for example a test that fails, gets fixed, then passes). |
| Repeated actions | 1.2 | The same call with the same result 3 or more times in one context window. |
| Edit churn | 0.4 | Edits that undo an earlier edit, or one file edited many times while checks keep failing. |
| User feedback | 1.0 | Corrections ("that's wrong", "still failing", "revert that"), interruptions and declined tool calls. Thanks at the end is a small plus. |
| How it ended | 0.8 | A clean final reply, versus being interrupted, cut off mid-tool-call, or ending on an unanswered message. |
| Test tampering | 1.0 | Tests skipped, neutralized (`it.skip`, `@pytest.mark.skip`, `assert True`, …) or deleted, unless the user asked for it. |
| Substance | 0.6 | Sessions too small to teach anything. Q&A sessions are judged on the length of the answer instead. |
| Prompt clarity | 0.2 | A few words with no context, versus a prompt with error output, file references or the expected behavior. |
| Redaction | 0.3 | Traces so heavily redacted they are hard to learn from. |

A session with several tasks is split at each message you typed. The latest task counts for 60% and earlier ones share the remaining 40%.

## Edge cases

- **Exit codes and errors.** Codex doesn't flag failed tool calls, so outcomes come from exit-code lines and test-runner summaries in the output. For Claude Code, Pi, OpenCode and Gemini CLI the error flag is used as well. Codex commands that keep running in the background are matched to the output of their later polls.
- **Unknown is not failure.** These count as "unknown", not "failed":
  - output that was cut off before the end (the summary is usually at the end);
  - commands whose exit status is hidden (`|| true`, `; echo`, piped into another command);
  - background and watch-mode runs;
  - runs where no tests ran.
- **Exploration is not failure.** `grep` with no match, `ls` of a missing path, reading a file that contains "error": none of these count against the agent.
- **Declined tool calls** (and Gemini CLI cancellations) count as user feedback, not agent errors.
- **Project-specific checks** (`./scripts/check.sh`, MCP test tools) can't be recognized. If one ran after the last edit, "Checked its work" is skipped rather than penalized.
- **Checks you ask for later count too.** "Run the tests" in a follow-up counts toward the earlier edits, as long as there are no new edits in between.
- **Subagents.** Work in a subagent counts at the point where it was started. Subagents whose starting point is unknown are never used to judge the order of edits and checks.
- **Harness messages.** Text the agent inserts into your messages (system reminders, command output, `CLAUDE.md`/`AGENTS.md` blocks, resumed-session summaries) is ignored when looking at your messages.
- **Languages.** The correction phrases are English. For sessions in other languages, "User feedback" is skipped rather than assumed positive.
- **Timestamps.** If timestamps go backwards, "Checked its work" is skipped, because the order of events can't be trusted.

## Limits

Everything in a trace comes from the uploader's machine and could be edited. That's why the estimate is capped and votes override it. The weights are hand-set for now. Once enough traces have votes, the plan is to fit them to vote outcomes and bump the scorer version, which re-scores all traces automatically.

## API

`GET /api/v1/traces/:id` returns `contentEstimate: { score, confidence, version, signals: [{ code, impact, detail }] } | null`. `impact` is the signal's contribution, positive or negative. `null` means the trace hasn't been scored yet.
