"use client";

import type { ExportJob } from "@traces-host/api-contract";
import Link from "next/link";
import { useState } from "react";
import { useExportJob } from "@/components/export-panel";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";
import { formatBytes, formatInt, formatRelative } from "@/lib/format";

const TONES: Record<ExportJob["status"], BadgeTone> = {
  queued: "neutral",
  building: "info",
  ready: "success",
  failed: "danger",
  expired: "outline",
};

/** One export in the dashboard; polls while building and fetches a fresh presigned link on demand. */
export function ExportRow({ initial }: { initial: ExportJob }) {
  const [job] = useExportJob(initial);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const current = job ?? initial;

  async function download() {
    setBusy(true);
    try {
      const fresh = await api<ExportJob>(`/exports/${encodeURIComponent(current.id)}`);
      if (fresh.downloadUrl) window.location.assign(fresh.downloadUrl);
      else
        toast({
          title: "Download unavailable",
          description: `This export is ${fresh.status}.`,
          tone: "error",
        });
    } catch (err) {
      toast({ title: "Download failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-3 rounded-xl border border-border p-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={TONES[current.status]}>{current.status}</Badge>
          <span className="font-mono text-xs text-fg-subtle">{current.format}</span>
          {current.collectionId ? (
            <Link
              href={`/c/${current.collectionId}`}
              className="text-sm text-accent-text hover:underline"
            >
              collection
            </Link>
          ) : (
            <span className="text-sm text-fg-muted">search filter</span>
          )}
        </div>
        <p className="text-sm text-fg-muted">
          {current.traceCount !== null ? `${formatInt(current.traceCount)} traces` : "counting…"}
          {current.excludedCount ? ` · ${formatInt(current.excludedCount)} excluded` : ""}
          {current.sizeBytes ? ` · ${formatBytes(current.sizeBytes)}` : ""} · created{" "}
          {formatRelative(current.createdAt)}
          {current.expiresAt && current.status === "ready"
            ? ` · expires ${formatRelative(current.expiresAt)}`
            : ""}
        </p>
        {current.error ? <p className="text-sm text-danger-text">{current.error}</p> : null}
      </div>
      {current.status === "ready" ? (
        <Button size="sm" onClick={download} loading={busy}>
          Download
        </Button>
      ) : null}
    </li>
  );
}
