import type { Me } from "@traces-host/api-contract";
import type { AgentId } from "@traces-host/format";
import type { SessionRef } from "@traces-host/parsers";
import type { Strength, TracesContext } from "@traces-host/sdk";
import {
  acceptDisclaimer,
  acceptTerms,
  addToCollection,
  type CollectionChoice,
  DISCLAIMER_TEXT,
  describeResult,
  disclaimerAccepted,
  discover,
  fetchMe,
  mapPool,
  NerRequiredForPublishError,
  NotLoggedInError,
  needsTermsAcceptance,
  nerRequiredForPublish,
  type PreparedTrace,
  prepareTrace,
  resolveSession,
  resolveWritableCollection,
  TracesError,
  termsLinks,
  termsNoticeLines,
  UPLOAD_CONCURRENCY,
  type UploadResult,
  unchangedUpload,
  uploadPrepared,
} from "@traces-host/sdk";
import { renderBar, truncate } from "../util/format.js";
import { confirm, isInteractive, StatusLine } from "../util/prompt.js";
import { err, out } from "../util/style.js";
import { runLogin } from "./auth.js";
import { blockedLines, reportLines, setupRedaction, warn } from "./common.js";

export interface UploadOptions {
  publish?: boolean;
  yes?: boolean;
  title?: string;
  agent?: AgentId;
  ner: boolean;
  /** Download missing NER models without asking (accepts the download under --yes). */
  downloadNer?: boolean;
  /** Publish traces flagged `ner_budget_exceeded` anyway (--allow-partial-ner). */
  allowPartialNer?: boolean;
  strength?: Strength;
  json?: boolean;
  force?: boolean;
  /** `owner/name`, a collection URL or id to upload into. */
  collection?: string;
}

interface Outcome {
  session: string;
  /** `refused`: not published because it needs name detection it didn't get (see `message`). */
  status: "uploaded" | "blocked" | "unchanged" | "failed" | "refused";
  traceId?: string;
  traceStatus?: string;
  url?: string;
  /** `owner/name` the trace was uploaded into (when --collection was given). */
  collection?: string;
  message?: string;
}

/** Ensures the one-time disclaimer was accepted (interactively or via --yes). */
export async function ensureDisclaimer(
  ctx: TracesContext,
  yes: boolean | undefined,
  quiet = false,
): Promise<void> {
  if (await disclaimerAccepted(ctx.state)) return;
  if (!yes) {
    if (!isInteractive()) {
      throw new TracesError(
        "First upload: re-run with --yes to accept the disclaimer (use at your own risk; CC0 on publish).",
      );
    }
    process.stderr.write(`\n${DISCLAIMER_TEXT}\n\n`);
    if (!(await confirm("Accept and continue?", false)))
      throw new TracesError("Disclaimer not accepted; nothing was uploaded.");
  } else if (!quiet) {
    process.stderr.write(
      err.dim(
        "Disclaimer accepted via --yes (use at your own risk; published traces are CC0-1.0).\n",
      ),
    );
  }
  await acceptDisclaimer(ctx.state);
}

/**
 * Before publishing: makes sure the user accepted the current Terms of Service (and Disclaimer,
 * having read the Privacy notice), asking interactively or accepting via --yes. `me` is a fresh
 * GET /me; servers that don't send `termsAccepted` don't enforce Terms, so nothing happens.
 */
export async function ensureTermsForPublish(
  ctx: TracesContext,
  me: Me,
  yes: boolean | undefined,
  quiet = false,
): Promise<void> {
  if (!needsTermsAcceptance(me)) return;
  const links = termsLinks(ctx.client.origin);
  if (!yes) {
    if (!isInteractive()) {
      throw new TracesError(
        "Publishing requires accepting the traces.host Terms of Service and Disclaimer; nothing was uploaded. " +
          `Run the command in a terminal to review and accept them, pass --yes to accept them, or accept them at ${links.account}.`,
      );
    }
    process.stderr.write(`\n${termsNoticeLines(links).join("\n")}\n\n`);
    if (!(await confirm("Accept the Terms and continue?", false)))
      throw new TracesError(
        "Terms not accepted; nothing was published. Run without --publish to upload private drafts.",
      );
  } else if (!quiet) {
    process.stderr.write(
      err.dim(
        `Terms of Service and Disclaimer accepted via --yes (${links.terms}, ${links.disclaimer}).\n`,
      ),
    );
  }
  await acceptTerms(ctx.client, me.termsVersion, links);
}

async function ensureLoggedIn(ctx: TracesContext, jsonMode: boolean): Promise<void> {
  if (await ctx.auth.getToken()) return;
  if (!jsonMode && isInteractive() && (await confirm("You're not logged in. Log in now?", true))) {
    await runLogin(ctx, { browser: true });
    if (await ctx.auth.getToken()) return;
  }
  throw new NotLoggedInError();
}

/** Multi-line progress block for concurrent uploads (TTY only). */
class ProgressBlock {
  #rows: { label: string; fraction: number; note: string }[] = [];
  #drawn = 0;
  readonly enabled = Boolean(process.stderr.isTTY);

  add(label: string): number {
    this.#rows.push({ label, fraction: 0, note: "" });
    return this.#rows.length - 1;
  }

  set(i: number, fraction: number, note: string): void {
    const r = this.#rows[i];
    if (!r) return;
    r.fraction = fraction;
    r.note = note;
    this.draw();
  }

  draw(): void {
    if (!this.enabled) return;
    const cols = process.stderr.columns || 100;
    let s = this.#drawn > 0 ? `\u001b[${this.#drawn}A` : "";
    for (const r of this.#rows) {
      const line = `${renderBar(r.fraction, 20)} ${truncate(r.label, 40)} ${r.note}`;
      s += `\r\u001b[2K${truncate(line, cols - 1)}\n`;
    }
    this.#drawn = this.#rows.length;
    process.stderr.write(s);
  }
}

export async function runUpload(
  ctx: TracesContext,
  sessions: string[],
  opts: UploadOptions,
): Promise<number> {
  if (opts.title && sessions.length > 1)
    throw new TracesError("--title can only be used with a single session.");
  await ensureLoggedIn(ctx, Boolean(opts.json));
  // Resolve the collection before any (slow) redaction work, so a typo fails fast.
  const collection: CollectionChoice | null = opts.collection
    ? await resolveWritableCollection(ctx.client, opts.collection)
    : null;
  await ensureDisclaimer(ctx, opts.yes, opts.json);
  if (collection && !opts.json)
    process.stderr.write(err.dim(`Uploading into ${collection.ref} (${collection.title})\n`));

  // Fetched once: the GitHub username redaction hint and, with --publish, the Terms status.
  const me = await fetchMe(ctx.client);
  const rctx = await setupRedaction(ctx, {
    ner: opts.ner,
    strength: opts.strength,
    allowDownloadPrompt: !opts.yes && !opts.json,
    downloadNer: opts.downloadNer,
    allowPartialNer: opts.allowPartialNer,
    askEvenIfDeclined: Boolean(opts.publish),
    fetchGithub: true,
    me,
  });
  const refs = await discover({ agent: opts.agent });
  const targets: SessionRef[] = [];
  for (const s of sessions) {
    const ref = await resolveSession(s, refs);
    if (!targets.includes(ref)) targets.push(ref);
  }

  const state = await ctx.state.read();
  const outcomes: Outcome[] = [];
  const ready: PreparedTrace[] = [];
  const status = new StatusLine();
  for (const [i, ref] of targets.entries()) {
    const key = `${ref.agent}:${ref.sessionId}`;
    status.start(`Redacting ${i + 1}/${targets.length}: ${key}`);
    let p: PreparedTrace;
    try {
      p = await prepareTrace(ref, rctx, { title: opts.title });
    } catch (e) {
      status.stop();
      outcomes.push({
        session: key,
        status: "failed",
        message: `could not read session: ${(e as Error).message}`,
      });
      continue;
    }
    status.stop();
    if (!opts.json) {
      process.stderr.write(
        `${err.bold(key)} ${truncate(p.trace.title, 60)}\n${reportLines(p.report).join("\n")}\n`,
      );
    }
    if (p.blocked) {
      if (!opts.json) process.stderr.write(`${blockedLines(p).join("\n")}\n`);
      outcomes.push({
        session: key,
        status: "blocked",
        message: p.report.verification.findings.map((f) => `${f.category}:${f.preview}`).join("; "),
      });
      continue;
    }
    const prev = unchangedUpload(p, state, {
      publish: Boolean(opts.publish),
      force: opts.force,
    });
    if (prev) {
      outcomes.push({
        session: key,
        status: "unchanged",
        traceId: prev.traceId,
        message: "unchanged since the last upload (use --force to upload again)",
      });
      continue;
    }
    ready.push(p);
  }

  // Publishing without name detection is refused unless the user turned it off on purpose
  // (uploadPrepared enforces it too); say so before the Terms and the CC0 confirmation. When only
  // some traces of a batch are refused, the others still upload
  // (docs/plans/PRODUCTION_READINESS_PLAN.md §R20); when all are, it's the command's error.
  if (opts.publish) {
    const refused = ready.filter((p) => nerRequiredForPublish(p));
    if (refused.length > 0 && refused.length === ready.length && outcomes.length === 0)
      throw new NerRequiredForPublishError(refused[0]!);
    for (const p of refused) {
      const message = new NerRequiredForPublishError(p).message;
      if (!opts.json) process.stderr.write(`${err.yellow("not published:")} ${message}\n`);
      outcomes.push({ session: p.sessionKey, status: "refused", message });
      ready.splice(ready.indexOf(p), 1);
    }
  }
  if (ready.length > 0 && opts.publish) await ensureTermsForPublish(ctx, me, opts.yes, opts.json);
  if (ready.length > 0 && opts.publish && !opts.yes) {
    if (!isInteractive())
      throw new TracesError(
        "--publish needs --yes when not running interactively (publishing releases traces under CC0-1.0).",
      );
    if (!(await confirm(`Publish ${ready.length} trace(s) publicly under CC0-1.0?`, false))) {
      throw new TracesError("Not published. Run without --publish to upload private drafts.");
    }
  }

  const block = new ProgressBlock();
  const rows = ready.map((p) => block.add(`${p.sessionKey.slice(0, 22)} ${p.trace.title}`));
  block.draw();
  const results = await mapPool(ready, UPLOAD_CONCURRENCY, async (p, i) => {
    try {
      const r: UploadResult = await uploadPrepared(p, {
        client: ctx.client,
        state: ctx.state,
        publish: Boolean(opts.publish),
        collectionId: collection?.id ?? null,
        onProgress: (pr) => block.set(rows[i]!, pr.fraction, pr.phase === "done" ? "" : pr.phase),
      });
      block.set(rows[i]!, 1, r.status);
      return { p, r, error: null as Error | null };
    } catch (e) {
      block.set(rows[i]!, 0, "failed");
      return { p, r: null, error: e as Error };
    }
  });
  // Unchanged sessions aren't re-uploaded; with --collection, add their existing traces instead.
  if (collection) {
    const unchanged = outcomes.filter((o) => o.status === "unchanged" && o.traceId);
    if (unchanged.length) {
      try {
        const r = await addToCollection(
          ctx,
          collection.id,
          unchanged.map((o) => o.traceId!),
        );
        const skipped = new Map(r.skipped.map((x) => [x.traceId, x.reason]));
        for (const o of unchanged) {
          const reason = skipped.get(o.traceId!);
          o.message =
            reason === undefined
              ? `unchanged since the last upload · added to ${collection.ref}`
              : reason === "already_added"
                ? `unchanged since the last upload · already in ${collection.ref}`
                : `unchanged since the last upload · not added to ${collection.ref} (${reason.replace("_", " ")})`;
          if (reason === undefined || reason === "already_added") o.collection = collection.ref;
        }
      } catch (e) {
        if (e instanceof Error && ["UpgradeRequiredError", "UnauthorizedError"].includes(e.name))
          throw e;
        for (const o of unchanged)
          o.message = `unchanged since the last upload · could not add to ${collection.ref}: ${(e as Error).message}`;
      }
    }
  }

  for (const { p, r, error } of results) {
    if (r) {
      outcomes.push({
        session: p.sessionKey,
        status: r.status === "failed" ? "failed" : "uploaded",
        traceId: r.traceId,
        traceStatus: r.status,
        url: r.url,
        ...(collection && !r.collectionIgnored ? { collection: collection.ref } : {}),
        message: describeResult(r, collection?.ref),
      });
    } else {
      // Version/auth/Terms problems apply to every upload: surface them as the command error.
      if (
        error &&
        ["UpgradeRequiredError", "UnauthorizedError", "TermsRequiredError"].includes(error.name)
      )
        throw error;
      outcomes.push({
        session: p.sessionKey,
        status: "failed",
        message: error?.message ?? "upload failed",
      });
    }
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(outcomes, null, 2)}\n`);
  } else {
    for (const o of outcomes) {
      const icon =
        o.status === "uploaded"
          ? out.green("✓")
          : o.status === "unchanged"
            ? out.dim("=")
            : out.red("✗");
      process.stdout.write(`${icon} ${o.session}  ${o.message ?? o.status}\n`);
    }
  }
  if (outcomes.length === 0) warn("Nothing to upload.");
  return outcomes.some((o) => ["failed", "blocked", "refused"].includes(o.status)) ? 1 : 0;
}
