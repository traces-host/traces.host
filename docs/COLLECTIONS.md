# Collections and datasets

Published traces are meant to be used. This page covers how to find good ones, group them into collections, and export them as datasets, along with how voting, quality scores and reputation decide what rises to the top.

## Finding traces

[Explore](/explore) searches every published trace. Type a query to search titles, tags, descriptions, prompts and the agent's replies (tool output isn't searched). Filters narrow the results by agent, model, language, tool usage, size, author, date and whether the trace includes reasoning.

Results can be sorted four ways:

| Sort | What comes first |
| --- | --- |
| Hot (default) | Well-rated traces published recently. |
| Top | The best-rated traces of all time. |
| New | The most recently published. |
| Relevance | The best matches for your query (only when you've typed one). |

Heavily downvoted traces are hidden by default. Tick **Include hidden** to see them.

The **quality filter** keeps low-rated traces out of your results:

| Preset | Keeps traces with |
| --- | --- |
| All | No filter. |
| No negatives | Quality of at least 0.45, by authors with reputation of at least 0. |
| Trusted | Quality of at least 0.6, by authors with reputation of at least 50. |

You can also set your own minimum quality and minimum author reputation. [How quality works](#voting-and-quality) explains what the numbers mean.

## Collections

A collection is a named, ordered group of traces with its own page, README and tags, a bit like a dataset repository. It can hold anyone's published traces, not just yours, so you can curate a set of "great debugging sessions" or "Rust refactors" from the whole library.

### Creating one

Create a collection from [Dashboard → Collections](/dashboard/collections), or from the **Collect** button on any trace.

- **Title**: up to 120 characters.
- **Name**: the URL slug, `/c/<your-username>/<name>`. Lowercase letters, digits, `.`, `_` and `-`, up to 64 characters. If you don't choose one, it's made from the title.
- **Visibility**: **public** (the default) or **private**.
- **Description** (up to 2,000 characters), **README** in Markdown (up to 50,000 characters) and **tags** (up to 10).

A collection holds up to 10,000 traces. You can rename it at any time in its settings. Links to the old name keep redirecting to it, unless you later reuse that name for another collection.

### Public and private

**Public** collections can be seen by anyone. They're listed on your profile and, once they hold at least one published trace, in [Explore → Collections](/explore/collections).

**Private** collections can only be seen by you, your contributors and moderators. They're never listed or indexed by search engines.

Either way, a collection only shows each visitor the traces they're allowed to see. Other people see only published traces; you also see your own drafts in it.

### Adding traces

- **From a trace's page:** click **Collect** and pick a collection.
- **In bulk:** on [Dashboard → Traces](/dashboard/traces), tick traces and choose **Add to collection**. Or open a collection's Traces tab and use **Add traces** to pick from your uploads.
- **While uploading:** see [Uploading into a collection](#uploading-into-a-collection).

You can add any published trace, and your own drafts. Each item can have a short note (up to 500 characters) explaining why it's there. Drafts in a collection stay private until you publish them, and they're never included in exports.

The owner can reorder items with **Move up** and **Move down** on the collection's Traces tab.

### Contributors

Collections can be built by a group. The owner invites contributors by GitHub username in the collection's settings. The invitation shows up on the invitee's [Dashboard → Collections](/dashboard/collections), where they can accept or decline it. Until they accept, nothing changes for them: they can't see a private collection, add to it or upload into it, and they aren't listed as a contributor. The owner sees pending invitations in the settings and can cancel them.

People who were added as contributors before invitations existed stay contributors.

| | Owner | Contributor |
| --- | --- | --- |
| See the collection, even if private | ✓ | ✓ |
| Add published traces and their own drafts | ✓ | ✓ |
| Upload straight into it | ✓ | ✓ |
| Remove items | Any item | Only items they added |
| Edit notes | Any item | Only items they added |
| Reorder, rename, change settings, delete | ✓ | |
| Invite or remove contributors | ✓ | Can remove themselves |

When a contributor is removed or leaves, the traces they added stay in the collection.

### Uploading into a collection

The **Upload here** button on a collection (shown to its owner and contributors) gives you the command:

```sh
npx @traces-host/cli@latest upload --collection octocat/agent-debugging
```

This opens the session picker with the collection chosen. Each upload is added to the collection once it's processed. It stays a draft, visible only to you, until you publish it. You can also choose a collection in the picker itself, or on the [Upload](/upload) page. See [Choosing a collection](CLI.md#choosing-a-collection).

### Likes and Explore

Signed-in users can like other people's public collections. [Explore → Collections](/explore/collections) lists public collections that hold at least one published trace, sorted by:

- **Trending** (default): collections with recent likes and recent updates.
- **Most liked**, **Most traces** and **Recently updated**.

Search matches a collection's title, name, description, owner or an exact tag.

### Deleting a collection

**Delete** in the collection's settings removes the collection, its likes and its contributor list. The traces in it are not affected.

## Exporting datasets

An export bundles published traces into a zip file you can load straight into a training or analysis pipeline. You can export:

- **A collection:** **Export dataset** on the collection's page, or `traces pull owner/name` from the terminal.
- **Search results:** **Export results** on [Explore](/explore) exports every trace matching the current filters.
- **Through the API:** `POST /api/v1/exports`. See the [REST API](API.md#exports).

You need to be signed in to start an export.

### Options

| Option | Choices |
| --- | --- |
| Format | **Canonical** (the default): the full [traces.host/v1 format](FORMAT.md). **OpenAI chat**: Chat Completions-style records, ready for most fine-tuning tools. See [Other download formats](FORMAT.md#other-download-formats). |
| Reasoning | Include the model's reasoning (the default) or leave it out. |
| Replacements | **Synthetic values** (the default): placeholders replaced with realistic fake values. **Placeholders**: the `[REDACTED_…]` text exactly as reviewed. See [Synthetic replacements](REDACTION.md#synthetic-replacements). |
| Quality | A quality preset, minimum quality, minimum author reputation, and whether to include hidden traces. |

Exports only ever include **published** traces. Drafts (even your own), and traces by banned authors, are left out. The export records how many traces were excluded and why.

Collection exports include heavily downvoted traces unless you turn that off; search exports leave them out unless you turn it on.

### What's in an export

```text
traces-host-octocat-agent-debugging-2026-12-01.zip
├── README.md        dataset card (Hugging Face format), with the collection's README
├── LICENSE          the CC0-1.0 text
├── manifest.json    filters, counts, exclusions, checksums, every trace id and revision
├── schema.json      the traces.host/v1 JSON Schema
└── data/
    ├── train-00000-of-00002.jsonl
    └── train-00001-of-00002.jsonl
```

- **`data/*.jsonl`** holds one trace per line, split into files of about 100 MB.
- **`README.md`** has YAML front matter (`license: cc0-1.0` and the collection's tags), so the folder can be uploaded to Hugging Face as a dataset as is. It also explains how redacted values were replaced.
- **`manifest.json`** records exactly what went in: the source, the filters applied, how many traces were excluded and for what reason, a SHA-256 checksum for each data file, and the id and revision of every trace.

### Limits

- Up to **10,000 traces** and **2 GB** per export. For a larger search, narrow the filters.
- **10 export builds per hour.** Downloading an export that's already built doesn't count.
- The download link is valid for **24 hours** after the export is built. Your recent exports are listed on [Dashboard → Exports](/dashboard/exports), where you can fetch a fresh link while it lasts.

Exports are cached. If nothing changed since someone built the same export with the same options, you get the existing file straight away. Any change to the traces or the collection (an edit, a new item, an unpublish) produces a new build. Private collections are never shared through this cache.

### Single traces

Every published trace has a **Download** menu with four options: canonical, OpenAI chat, OpenAI chat without reasoning (all with synthetic values), and canonical with placeholders. Files are gzipped JSON (`<id>.json.gz`). Anyone can download published traces, signed in or not.

## Voting and quality

Votes are how the library tells good traces from bad ones. Each published trace can get an upvote or a downvote from each eligible user.

**Who can vote.** You need a GitHub account at least 30 days old and a traces.host account at least 72 hours old. You can't vote on your own traces. Each user can cast 200 votes a day.

**What to vote for.** Upvote traces that are worth learning from: a real task, an agent that worked through it well (or failed in an instructive way), clean redaction. Downvote spam, near-empty sessions and traces that are mostly redacted noise. To report a leak or abuse, use **Report**, not a downvote.

### How quality is calculated

Each trace has a **quality** score between 0 and 1, shown on its page. It's the weighted share of upvotes, with a starting point based on the author's reputation:

```text
quality = (U + 4 × p0) / (U + D + 4)
```

- `U` and `D` are the summed weights of the upvotes and downvotes.
- `p0` is the starting point: 0.5 for a new author, rising toward 0.8 for authors with high reputation and falling toward 0.2 for authors with negative reputation.

A new trace starts near its author's `p0`, and real votes quickly outweigh it. A trace is **hidden** by default once its quality drops below 0.3 with at least 5 weighted votes.

**Vote weight.** Votes from users with more reputation count for more, from 1 (reputation 0 or less) up to 3 (very high reputation). Weights are recalculated nightly from each voter's current reputation.

**Sorting.** *Top* combines quality with the number of votes, so a well-liked trace with many votes ranks above one with a single upvote. *Hot* is the top score decayed by age, so newer traces get a chance.

## Reputation

Your reputation is built from the votes on your published traces. Each trace adds or subtracts according to its net votes, on a logarithmic scale, so steady good work counts for more than one viral trace:

```text
reputation = Σ over your published traces of 10 × sign(U − D) × log₂(1 + |U − D|)
```

A trace a moderator removes as spam costs an extra 50 points. Unpublishing or deleting a trace removes its contribution. Reporting a leak in your own trace never costs anything.

Reputation shows as a badge next to your name, with a tier:

| Tier | Reputation |
| --- | --- |
| New | below 1 |
| Member | 1 or more |
| Trusted | 50 or more |
| Veteran | 500 or more |

It matters in four places: it sets the starting quality of your new traces, it weights your votes, it's used by the quality filters in search and exports, and at 20 or more, your leak reports hide a trace immediately.

## Reporting a trace

If a published trace leaks something, is spam, or is harmful, open its **More** menu and choose **Report**. Pick a reason (personal information leak, secret or credential leak, low quality, spam, malicious content, or other) and add details if they help (up to 2,000 characters). You don't need an account: if your data leaked in someone else's trace, you can report it without signing in, and leave an email address if you want a moderator to be able to reach you. It is never shown publicly and is deleted after the report is resolved.

- **Leak reports from established users** (reputation 20 or more) and from the trace's owner **quarantine the trace immediately**: it's hidden from everyone but its owner while a moderator reviews it.
- **Other reports**, including every report filed without signing in, go to the moderators, who decide what to do. Leak reports are at the top of their queue.

You can report each trace once per reason, and up to 20 traces a day. Reporting a leak in your own trace is always free; see [Changing a published trace](REVIEWING.md#changing-a-published-trace).
