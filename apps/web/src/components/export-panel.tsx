"use client";

import type { ExportJob } from "@traces-host/api-contract";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button, buttonClasses, Spinner } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Dialog } from "@/components/ui/dialog";
import { DownloadIcon } from "@/components/ui/icons";
import { Checkbox, FieldHint, Label, Select } from "@/components/ui/input";
import { api, errorMessage } from "@/lib/api-client";
import { formatBytes, formatInt } from "@/lib/format";

const POLL_MS = 2000;
const TERMINAL = new Set(["ready", "failed", "expired"]);

/** Polls GET /exports/:id until the job reaches a terminal state. Exported for the dashboard. */
export function useExportJob(
  initial: ExportJob | null,
): [ExportJob | null, (j: ExportJob | null) => void] {
  const [job, setJob] = useState<ExportJob | null>(initial);
  useEffect(() => {
    if (!job || TERMINAL.has(job.status)) return;
    const id = job.id;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const next = await api<ExportJob>(`/exports/${encodeURIComponent(id)}`);
        if (!cancelled) setJob(next);
      } catch {
        // transient: retry on the next tick by re-setting the same job
        if (!cancelled) setJob((j) => (j ? { ...j } : j));
      }
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [job]);
  return [job, setJob];
}

export function ExportStatus({ job }: { job: ExportJob }) {
  if (job.status === "ready") {
    const excluded = job.excludedCount ?? 0;
    return (
      <div className="flex flex-col gap-3 text-sm">
        <Callout tone="success" title="Dataset ready">
          <p>
            {formatInt(job.traceCount)} traces
            {job.sizeBytes ? ` · ${formatBytes(job.sizeBytes)}` : ""}
            {excluded ? ` · ${formatInt(excluded)} excluded by quality filters or visibility` : ""}
          </p>
        </Callout>
        {job.downloadUrl ? (
          <a
            href={job.downloadUrl}
            className={buttonClasses({ className: "self-start" })}
            rel="nofollow"
          >
            <DownloadIcon />
            Download .zip
          </a>
        ) : null}
        {job.expiresAt ? (
          <FieldHint>Link valid until {new Date(job.expiresAt).toLocaleString()}.</FieldHint>
        ) : null}
      </div>
    );
  }
  if (job.status === "failed")
    return (
      <Callout tone="danger" title="Export failed">
        <p>{job.error ?? "Unknown error."}</p>
      </Callout>
    );
  if (job.status === "expired")
    return (
      <p className="text-sm text-fg-muted">
        This export expired. Build it again to get a fresh link.
      </p>
    );
  return (
    <div className="flex items-start gap-3 text-sm" aria-live="polite">
      <Spinner className="mt-0.5 text-fg-subtle" />
      <div className="flex flex-col gap-0.5">
        <p className="font-medium">
          {job.status === "queued" ? "Queued…" : "Building the dataset…"}
        </p>
        <p className="text-fg-muted">
          You can leave this page; it will also appear in{" "}
          <Link href="/dashboard/exports" className="text-fg underline decoration-border-strong">
            your exports
          </Link>
          .
        </p>
      </div>
    </div>
  );
}

/**
 * "Export as dataset" button + dialog: POST /api/v1/exports (collection and/or filter), then poll
 * GET /api/v1/exports/:id until ready and offer the zip.
 */
export function ExportButton({
  collectionId,
  filter,
  signedIn,
  label = "Export dataset",
}: {
  collectionId?: string;
  filter?: Record<string, string>;
  signedIn: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<"canonical" | "openai-chat">("canonical");
  const [includeReasoning, setIncludeReasoning] = useState(true);
  const [replacements, setReplacements] = useState<"surrogates" | "placeholders">("surrogates");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useExportJob(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await api<ExportJob>("/exports", {
        method: "POST",
        body: { collectionId, filter, format, includeReasoning, replacements },
      });
      setJob(created);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!signedIn) {
    return (
      <Link
        href="/sign-in"
        className={buttonClasses({ variant: "outline", size: "sm" })}
        title="Sign in to export datasets"
      >
        <DownloadIcon />
        {label}
      </Link>
    );
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <DownloadIcon />
        {label}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Export as dataset"
        description="A zip of JSONL shards, a dataset card (README.md), a manifest and the CC0 license."
      >
        {job ? (
          <div className="flex flex-col gap-3">
            <ExportStatus job={job} />
            <div className="flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => setJob(null)}>
                New export
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="export-format">Format</Label>
              <Select
                id="export-format"
                value={format}
                onChange={(e) => setFormat(e.target.value as typeof format)}
              >
                <option value="canonical">Canonical (traces.host/v1)</option>
                <option value="openai-chat">OpenAI chat (messages + tool_calls)</option>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="export-replacements">Redacted values</Label>
              <Select
                id="export-replacements"
                value={replacements}
                onChange={(e) => setReplacements(e.target.value as typeof replacements)}
              >
                <option value="surrogates">Realistic fake values (training-ready)</option>
                <option value="placeholders">Placeholders like [REDACTED_EMAIL_1]</option>
              </Select>
              <FieldHint>
                {replacements === "surrogates"
                  ? "Each redaction becomes a consistent synthetic value (reserved example domains, fictional phone numbers, invented names, random keys). Nothing real is restored."
                  : "Redactions stay as typed placeholders; format hints are in redaction.shapes."}
              </FieldHint>
            </div>
            <label className="flex cursor-pointer items-center gap-2.5 text-sm">
              <Checkbox
                checked={includeReasoning}
                onChange={(e) => setIncludeReasoning(e.target.checked)}
              />
              Include reasoning blocks
            </label>
            <FieldHint>
              Quality filters (preset, min rep, min quality) apply at export time; excluded traces
              are listed in the manifest. Exported files cannot be recalled after download, even if
              a trace is later removed.
            </FieldHint>
            {error ? (
              <p role="alert" className="text-sm text-danger-text">
                {error}
              </p>
            ) : null}
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" loading={busy}>
                Build export
              </Button>
            </div>
          </form>
        )}
      </Dialog>
    </>
  );
}
