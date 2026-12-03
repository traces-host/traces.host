# Reviewing and publishing

Every upload lands as a **private draft** that only you can see. This page covers what happens next: checking the draft, fixing what the redactor missed, publishing it, and changing your mind later.

## A trace's life

A trace moves through a few states. You see them as badges in [Drafts](/drafts) and on your [dashboard](/dashboard/traces).

| Status | What it means | Who can see it |
| --- | --- | --- |
| Uploading | The CLI has started the upload but not finished it. | You |
| Processing | The server is checking the format and indexing it. This usually takes seconds. | You |
| Draft | Ready for you to review. | You |
| Published | Public under CC0: searchable, downloadable, open to votes. | Everyone |
| Failed | The first upload couldn't be processed. The draft page shows why. | You |
| Quarantined | Hidden after a leak report while a moderator looks at it. | You |
| Removed | Taken down by a moderator. | Nobody, including you |

The server never redacts or re-scans your trace. It checks that the upload is a valid trace that the CLI redacted, with at least one prompt and one reply, and stores it as is. What the CLI missed stays in the trace until you remove it, which is why the review step matters.

## The Drafts page

[Drafts](/drafts) lists everything that isn't published yet: drafts, traces still processing, failed uploads and quarantined traces. It refreshes on its own while anything is processing.

A second section, **Updates waiting for review**, lists published traces that you re-uploaded with newer content. See [Updates to published traces](#updates-to-published-traces).

If you haven't accepted the current Terms of Service, a notice at the top links to [Settings → Account](/settings/account), where you can accept them. You need them to publish.

## Reviewing a draft

Open a draft to see the full trace as others will see it: prompts, replies, reasoning, tool calls and tool output, including subagents. Every redacted value is highlighted.

**Step through the redactions.** The redaction bar at the top shows something like `3 / 47`. Press `N` for the next redaction and `Shift+N` for the previous one, or filter by category (emails, secrets, names…). Check two things at each one: that the redaction was needed, and that the text around it doesn't give the value away anyway.

**Read the risk flags.** The sidebar lists the redaction counts by category and the CLI's risk flags, notes like "Output of sensitive files was removed" or "NER found person names". High-severity flags also appear in a banner at the top. Each flag points at something worth reading closely. [Risk flags](REDACTION.md#risk-flags) lists them all.

**Look for what rules can't catch.** Automated redaction is good at secrets with known formats, emails and paths. It is weaker at:

- names written in unusual ways, or inside code;
- your employer's or clients' names, unless they're in your deny list;
- internal hostnames and URLs that don't look internal;
- details that identify you without being sensitive on their own, like a distinctive bug in a product you work on.

### Redacting what was missed

Select the text you want gone and click **Redact selection**, then **Apply**. You can select several pieces before applying.

- **Every exact copy goes.** The text is replaced everywhere it appears in the trace: messages, tool input and output, subagents, even tool names. Each distinct string gets its own placeholder, such as `[REDACTED_MANUAL_1]`.
- **It must match exactly.** If you see "No exact matches", the displayed text differs from the stored text, often because of Markdown formatting. Select a shorter piece of plain text.
- **Selections are 4 to 2,000 characters.**
- **Old versions are deleted.** Applying a redaction saves a new revision and immediately deletes the older ones, along with any download copies and cached exports that contained the text. The original can't be recovered from traces.host.
- **It sticks.** traces.host remembers what you redacted (encrypted) and redacts it again in every later upload of the same session. A trace remembers up to 1,000 strings.

If a value keeps turning up across sessions, add it to your [deny list](CLI.md#redaction-settings) instead, so the CLI removes it before upload.

### Title, description and tags

Good metadata helps people find your trace.

- **Title**: up to 300 characters. The CLI uses the session's own title, or the first line of your first prompt. Once you edit it, later uploads keep your title.
- **Description**: up to 5,000 characters. Say what the task was and whether the agent succeeded.
- **Tags**: up to 10, lowercase letters, digits and hyphens, such as `refactoring` or `flaky-tests`.

## Publishing

Click **Publish…** on the draft page. The dialog reminds you what publishing means and asks you to confirm that:

- you dedicate the trace to the public domain under [CC0-1.0](https://creativecommons.org/publicdomain/zero/1.0/);
- you have the right to share it;
- you reviewed it and accept the [Disclaimer](/disclaimer).

If the CLI's name detector didn't run on the trace (risk flag `ner_not_run` or `ner_failed`), or ran on only part of it because the trace had more text than it scans (about 2 MB, risk flag `ner_budget_exceeded`), the dialog also asks you to confirm that you checked it for names of people and organizations yourself. The same applies to publishing an update to a published trace.

You also need the current [Terms of Service](/terms) accepted. Accept them once at [Settings → Account](/settings/account), or from the CLI. You're asked again only when they change.

After publishing, you land on the trace's public page at `/t/<id>`. It appears in [Explore](/explore) and search, and people can vote on it, download it and add it to collections.

You can also publish at upload time with `traces upload --publish`, which skips the draft. Only do that for sessions you've already checked with `traces preview`. It needs the name detector, unless you pass `--no-ner`.

A draft can't be published while it's quarantined.

## Updates to published traces

When you upload a session again after publishing it, the public version doesn't change on its own. The new upload waits as a **pending update**:

- A banner on the trace says "A newer version of this session is waiting for review".
- **Review** opens the update in the same review page as a draft, with the same redaction tools.
- **Publish update** replaces the public version. Votes, collections and the link stay the same.
- **Discard update** throws the new version away. If the session keeps going, its next upload will wait for review again.

Only the latest pending update is kept; a newer upload replaces an older one. Uploading with `traces upload --publish` skips the wait and publishes the update straight away.

## Changing a published trace

The public page doesn't have editing tools. To change a published trace's details or redact more text, unpublish it, edit it as a draft, and publish it again. Its link, votes and collections are kept.

If you spot a leak in your own published trace, **unpublish it first**. That hides it from everyone immediately. Then redact and republish.

You can also choose **Report a leak** in the trace's **More** menu. On your own trace, that quarantines it at once and never counts against you, but only a moderator can lift a quarantine, so unpublishing is faster when you can fix it yourself.

## Unpublishing and deleting

Both are in the **More** menu on the trace's page. Deleting is also on the draft page.

**Unpublish** turns the trace back into a private draft. It disappears from search, collections and new exports. Votes are kept but stop counting toward your reputation until you publish again.

**Delete** removes the trace for good: every revision, every download copy, and every cached export that contained it. Its votes stop counting toward your reputation. This can't be undone.

If the trace is a credited [Traces Code](TRACES_CODE.md#earning-credit) session, unpublishing takes back 5% of the credit it earned (every time), and deleting takes back 50%. The dialog tells you the amount first.

### What can't be undone

- **Copies other people made.** Once a trace is published, anyone can download it or include it in an export. Unpublishing or deleting it on traces.host doesn't reach those copies.
- **Deleting.** No revisions are kept.
- **Manual redactions.** The older versions are deleted when you apply one.

## Moderation

Moderators act on reports and on traces that break the [Terms](/terms#moderation). From your side:

**Quarantined.** A leak report from you, or from an established user, hides the trace straight away while a moderator looks at it. Other reports go to the moderators first. While a trace is quarantined, you can open it in the draft editor to redact or delete it, but not publish it. A moderator restores it to its previous state, published or draft, once it's resolved.

**Removed.** A moderator took the trace down. It's hidden from everyone, you included, and the session can't be uploaded again. Removal for spam also costs reputation. The content is deleted automatically after 90 days, or sooner if you choose **Delete content now** on the notice. In rare cases a trace is placed on legal hold, and its content is kept until the hold ends.

**Banned.** All of the account's traces are hidden, and the only thing the account can do is delete itself.

Reporting other people's traces is covered in [Collections and datasets](COLLECTIONS.md#reporting-a-trace).

## Deleting your account

[Settings → Account](/settings/account) has a **Delete account** button. It removes all your traces, collections, exports and votes. As with deleting a single trace, copies other people already downloaded aren't affected.
