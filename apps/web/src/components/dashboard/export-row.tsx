"use client";

import type { ExportJob } from "@traces-host/api-contract";
import Link from "next/link";
import { useState } from "react";
import { useExportJob } from "@/components/export-panel";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DownloadIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";
import { formatBytes, formatInt, formatRelative } from "@/lib/format";

const STATUS: Record<ExportJob["status"], { tone: BadgeTone; label: string }> = {
  queued: { tone: "neutral", label: "Queued" },
  building: { tone: "info", label: "Building" },
  ready: { tone: "success", label: "Ready" },
  failed: { tone: "danger", label: "Failed" },
  expired: { tone: "outline", label: "Expired" },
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
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          {current.collectionId ? (
            <Link
              href={`/c/${current.collectionId}`}
              className="text-body-large text-on-surface hover:underline"
            >
              Collection export
            </Link>
          ) : (
            <span className="text-body-large text-on-surface">Search export</span>
          )}
          <Badge tone={STATUS[current.status].tone}>{STATUS[current.status].label}</Badge>
          <span className="font-mono text-body-small text-on-surface-subtle">{current.format}</span>
        </div>
        <p className="text-body-medium text-on-surface-variant">
          {current.traceCount !== null ? `${formatInt(current.traceCount)} traces` : "counting…"}
          {current.excludedCount ? ` · ${formatInt(current.excludedCount)} excluded` : ""}
          {current.sizeBytes ? ` · ${formatBytes(current.sizeBytes)}` : ""} · created{" "}
          {formatRelative(current.createdAt)}
          {current.expiresAt && current.status === "ready"
            ? ` · expires ${formatRelative(current.expiresAt)}`
            : ""}
        </p>
        {current.error ? <p className="text-body-medium text-error">{current.error}</p> : null}
      </div>
      {current.status === "ready" ? (
        <Button size="sm" variant="outline" onClick={download} loading={busy}>
          <DownloadIcon />
          Download
        </Button>
      ) : null}
    </li>
  );
}
