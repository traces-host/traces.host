/**
 * Text for `/traces upload` and `/traces publish` in Traces Code: plain functions over the
 * protocol's results, so the fork's overlay only renders them.
 */
import type {
  PrepareResult,
  PreviousUpload,
  ProgressParams,
  RedactionStatusResult,
  UploadResult,
} from "@traces-host/cli-protocol";

export type TracesCommand =
  | { action: "status" }
  | { action: "upload"; publish: boolean }
  | { action: "help"; unknown: string | null };

export const TRACES_COMMAND_USAGE = [
  "/traces: your traces.host account, usage and credit",
  "/traces upload: redact this session with your traces CLI and upload it as a private draft",
  "/traces publish: the same, then publish it under CC0-1.0 (earns credit)",
];

/** Parses the text typed after `/traces`. */
export function parseTracesCommand(text: string): TracesCommand {
  const [word, ...rest] = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (rest.length > 0) return { action: "help", unknown: text.trim() };
  switch (word) {
    case undefined:
    case "status":
      return { action: "status" };
    case "upload":
    case "draft":
      return { action: "upload", publish: false };
    case "publish":
      return { action: "upload", publish: true };
    case "help":
      return { action: "help", unknown: null };
    default:
      return { action: "help", unknown: word };
  }
}

/** "3 path, 1 secret", most frequent first. */
export function formatCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).filter(([, n]) => n > 0);
  if (entries.length === 0) return "nothing redacted";
  return entries
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
}

/**
 * Uploading would only repeat the last upload: the content is the same, and it's a draft
 * again or already published.
 */
export function isUnchanged(previous: PreviousUpload | null, publish: boolean): boolean {
  return Boolean(previous?.sameContent && (!publish || previous.published));
}

export interface ReviewContext {
  /** The session (or a subagent) is still running. */
  running: boolean;
  /** Signed in to different accounts: the upload won't earn Traces Code credit. */
  accountMismatch: { agent: string; cli: string } | null;
}

/** What the review form says about the redacted session, before anything is uploaded. */
export function reviewLines(p: PrepareResult, ctx: ReviewContext): string[] {
  const lines = [
    `"${p.title}" (${p.messageCount} messages)`,
    `Redacted: ${formatCounts(p.counts)}.`,
  ];
  for (const f of p.riskFlags) {
    const label = f.severity === "high" ? "High risk" : f.severity === "warn" ? "Warning" : "Note";
    lines.push(`${label}: ${f.message}`);
  }
  lines.push(
    p.ner.backend
      ? `Names checked locally with ${p.ner.backend}.`
      : "Names were not checked with the local name detector.",
  );
  if (p.nerRequiredForPublish)
    lines.push(
      nerPartial(p)
        ? "The session has more text than the name detector scans: publishing asks you first. Drafts upload either way."
        : "Publishing needs the name detector: you'll be asked to download it or to publish without it. Drafts upload either way.",
    );
  for (const w of p.warnings) lines.push(w);
  if (ctx.running)
    lines.push("The session is still running: it uploads as of its last finished step.");
  if (ctx.accountMismatch)
    lines.push(
      `Your traces CLI is signed in as @${ctx.accountMismatch.cli}, not @${ctx.accountMismatch.agent}: ` +
        "the trace goes to that account and won't earn Traces Code credit.",
    );
  if (p.previous)
    lines.push(
      p.previous.published
        ? "This session was published before: this uploads an update."
        : "This session was uploaded before: this replaces that draft.",
    );
  lines.push(
    "Review the draft on traces.host before you publish it: automated redaction can miss things.",
  );
  return lines;
}

/** Why a session can't be uploaded: values that survived redaction (masked). */
export function blockedMessage(p: PrepareResult): string {
  const found = p.findings.slice(0, 5).map((f) => `${f.category} in ${f.field}: ${f.preview}`);
  return [
    `Not uploaded: ${p.findings.length} value(s) still look like secrets after redaction.`,
    ...found,
    'Add them to your deny list (`traces config add deny "<value>"`) and try again.',
  ].join("\n");
}

/** A short progress line for a toast, or null for steps not worth showing. */
export function progressMessage(p: ProgressParams): string | null {
  switch (p.phase) {
    case "parse":
      return "Reading the session…";
    case "redact":
      return "Redacting the session on your computer…";
    case "download": {
      const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
      return `Downloading the name detector: ${mb(p.done)}${p.total ? ` of ${mb(p.total)}` : ""}…`;
    }
    case "upload":
      return `Uploading… ${Math.round(p.fraction * 100)}%`;
    case "processing":
      return "Processing on traces.host…";
    default:
      return null;
  }
}

/** The question asked before downloading the strength's missing NER models, or null if none. */
export function downloadQuestion(s: RedactionStatusResult): string | null {
  if (!s.nerEnabled || !s.available) return null;
  const missing = s.models.filter((m) => !m.cached);
  if (missing.length === 0) return null;
  const size = missing.reduce((n, m) => n + m.approxMb, 0);
  const names = missing.map((m) => m.name).join(" and ");
  const notes = missing.flatMap((m) => (m.note ? [m.note] : []));
  return [
    `Download the ${s.strength}-strength name detector (${names}, about ${size} MB, once)?`,
    `It runs on your computer and finds ${s.detects}.`,
    ...notes,
    "Without it, names are only caught by your details and your deny list.",
  ].join(" ");
}

export interface NerChoice {
  /** `partial`: publish anyway, preparing again with `allowPartialNer: true`. */
  value: "download" | "without" | "partial" | "draft";
  label: string;
  description: string;
}

/**
 * Name detection ran but didn't cover the whole trace (`ner_budget_exceeded`), and nothing else
 * is wrong with it. Only CLIs that understand `allowPartialNer` report `ner.partial`.
 */
export function nerPartial(p: PrepareResult): boolean {
  return (
    p.ner.partial === true &&
    p.ner.status === "loaded" &&
    !p.riskFlags.some((f) => f.code === "ner_failed")
  );
}

/**
 * The question asked when the user chose to publish but name detection didn't run on the prepared
 * trace (`PrepareResult.nerRequiredForPublish`, or an upload refused with `RPC_ERROR.nerRequired`):
 * download the models and redact again, publish without name detection (prepare again with
 * `ner: false`), or upload a private draft. Downloading is offered only when it can help. When it
 * ran but the trace had more text than it scans (`nerPartial`), the choice is to publish anyway
 * or upload a draft (docs/plans/PRODUCTION_READINESS_PLAN.md §R20).
 */
export function nerRequiredForm(
  p: PrepareResult,
  s: RedactionStatusResult,
): { title: string; message: string; options: NerChoice[]; defaultChoice: NerChoice["value"] } {
  if (nerPartial(p))
    return {
      title: "Publish with partial name detection?",
      message: [
        "This session has more text than the name detector scans (about 2 MB), so part of it was checked by rules only.",
        "Names of people and organizations may remain there, and published traces are public and permanent.",
      ].join(" "),
      options: [
        {
          value: "draft",
          label: "Upload a private draft instead",
          description: "Only you can see it. Review it on traces.host, then publish it there.",
        },
        {
          value: "partial",
          label: "Publish anyway",
          description:
            "The text the name detector didn't scan was checked by rules, your details and your deny list only.",
        },
      ],
      defaultChoice: "draft",
    };
  const why =
    p.ner.status === "not-downloaded"
      ? "the name detector isn't downloaded"
      : p.ner.status === "declined"
        ? "you declined downloading the name detector"
        : p.ner.status === "unavailable"
          ? "it can't run on this computer (run `traces doctor`)"
          : p.ner.status === "loaded"
            ? "it failed while redacting"
            : "it was skipped";
  const missing = s.models.filter((m) => !m.cached);
  const canDownload = s.available && missing.length > 0;
  const size = missing.reduce((n, m) => n + m.approxMb, 0);
  const options: NerChoice[] = [];
  if (canDownload)
    options.push({
      value: "download",
      label: "Download the name detector, then publish",
      description: `${missing.map((m) => m.name).join(" and ")}, about ${size} MB, once. The session is redacted again with it.`,
    });
  options.push(
    {
      value: "without",
      label: "Publish without name detection",
      description: "Names are caught only by your details and your deny list.",
    },
    {
      value: "draft",
      label: "Upload a private draft instead",
      description: "Only you can see it. Review it on traces.host, then publish it there.",
    },
  );
  return {
    title: "Publish without name detection?",
    message: [
      `Name detection didn't run on this session: ${why}.`,
      "Names of people and organizations may remain, and published traces are public and permanent.",
      `With the name detector, the CLI also finds ${s.detects}.`,
    ].join(" "),
    options,
    defaultChoice: canDownload ? "download" : "draft",
  };
}

/** The final message after an upload. */
export function resultMessage(r: UploadResult): string {
  if (r.timedOut) return `Uploaded; still processing. It will be at ${r.url}`;
  switch (r.status) {
    case "published":
      return `Published: ${r.url}`;
    case "draft":
      return `Draft ready for review: ${r.url}\nPublish it there when you've checked it.`;
    default:
      return `Uploaded (${r.summary}).`;
  }
}
