"use client";

import type { NerAcknowledgementReason } from "@traces-host/api-contract";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { NerAcknowledgement, PublishCredit } from "@/components/trace/trace-actions";
import { Button, buttonClasses } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { ApiClientError, api, errorMessage } from "@/lib/api-client";

/** Owner page path for a trace: published traces live under /t, the rest under /drafts. */
const ownerHref = (traceId: string, published: boolean) =>
  published ? `/t/${traceId}` : `/drafts/${traceId}`;

/**
 * Owner notice for a re-upload held back as a pending revision (a CLI upload of a session that
 * kept going, without --publish). Review opens it in the draft review UI; Publish/Discard call
 * POST /traces/:id/pending/publish and DELETE /traces/:id/pending. `credit` is the Traces Code
 * credit publishing the update would earn, shown in the publish dialog.
 */
export function PendingUpdateBanner({
  traceId,
  published,
  reviewing = false,
  credit,
}: {
  traceId: string;
  /** The live trace is public (otherwise the update applies to the draft). */
  published: boolean;
  /** Rendered on the review page itself (no Review button). */
  reviewing?: boolean;
  /** Traces Code credit publishing the update would earn, computed on the server (micro-USD). */
  credit?: { micros: number; repayMicros: number };
}) {
  const [dialog, setDialog] = useState<"publish" | "discard" | null>(null);
  const toggle = (d: "publish" | "discard") => (o: boolean) => setDialog(o ? d : null);
  return (
    <Callout tone="info" title="A newer version of this session is waiting for review">
      <p>
        {published
          ? "The public version stays as it is until you publish the update. Check its redactions first: once published, anyone can see and download it."
          : "The draft keeps its current content until you apply the update."}
      </p>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {reviewing ? null : (
          <Link
            href={`/drafts/${encodeURIComponent(traceId)}/pending`}
            className={buttonClasses({ variant: "outline", size: "sm" })}
          >
            Review
          </Link>
        )}
        <Button size="sm" onClick={() => setDialog("publish")}>
          {published ? "Publish update" : "Apply update"}
        </Button>
        <Button size="sm" variant="danger-ghost" onClick={() => setDialog("discard")}>
          Discard update
        </Button>
      </div>
      <PublishPendingDialog
        traceId={traceId}
        published={published}
        credit={credit}
        open={dialog === "publish"}
        onOpenChange={toggle("publish")}
      />
      <DiscardPendingDialog
        traceId={traceId}
        published={published}
        open={dialog === "discard"}
        onOpenChange={toggle("discard")}
      />
    </Callout>
  );
}

function PublishPendingDialog({
  traceId,
  published,
  credit,
  open,
  onOpenChange,
}: {
  traceId: string;
  published: boolean;
  credit?: { micros: number; repayMicros: number };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [accepted, setAccepted] = useState(false);
  // Set when the server says the update was redacted without (or with partial) name detection.
  const [nerReason, setNerReason] = useState<NerAcknowledgementReason | null>(null);
  const [nerAck, setNerAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();
  const needsConsent = (published && !accepted) || (nerReason !== null && !nerAck);

  async function publish() {
    setBusy(true);
    try {
      await api(`/traces/${encodeURIComponent(traceId)}/pending/publish`, {
        method: "POST",
        ...(nerAck ? { body: { acknowledgeNerNotRun: true } } : {}),
      });
      toast({
        title: published ? "Update published" : "Update applied",
        description: published ? "The public trace now shows the newer version." : undefined,
        tone: "success",
      });
      onOpenChange(false);
      router.push(ownerHref(traceId, published));
      router.refresh();
    } catch (err) {
      const reason =
        err instanceof ApiClientError
          ? (err.details as { reason?: unknown } | undefined)?.reason
          : undefined;
      if (reason === "ner_not_run" || reason === "ner_budget_exceeded") {
        setNerReason(reason);
        return;
      }
      toast({
        title: "Could not publish the update",
        description: errorMessage(err),
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={published ? "Publish this update?" : "Apply this update?"}
      description={
        published
          ? "The public trace is replaced by the newer version. Votes, collections and the link stay the same."
          : "The draft is replaced by the newer version."
      }
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={publish} loading={busy} disabled={needsConsent}>
            {published ? "Publish update" : "Apply update"}
          </Button>
        </>
      }
    >
      {published ? (
        <div className="grid gap-4">
          {credit && credit.micros > 0 ? (
            <PublishCredit {...credit} verb="Publishing this update" />
          ) : null}
          {nerReason ? (
            <NerAcknowledgement
              reason={nerReason}
              checked={nerAck}
              onChange={setNerAck}
              what="this update"
            />
          ) : null}
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 text-sm leading-relaxed transition-colors has-[:checked]:border-accent/40 has-[:checked]:bg-accent-subtle/40">
            <Checkbox
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              I have reviewed the newer version, including its redactions, and dedicate it to the
              public domain under CC0-1.0 like the current one.
            </span>
          </label>
        </div>
      ) : null}
    </Dialog>
  );
}

function DiscardPendingDialog({
  traceId,
  published,
  open,
  onOpenChange,
}: {
  traceId: string;
  published: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function discard() {
    setBusy(true);
    try {
      await api(`/traces/${encodeURIComponent(traceId)}/pending`, { method: "DELETE" });
      toast({ title: "Update discarded", tone: "success" });
      onOpenChange(false);
      router.push(ownerHref(traceId, published));
      router.refresh();
    } catch (err) {
      toast({
        title: "Could not discard the update",
        description: errorMessage(err),
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Discard this update?"
      description="The newer version is deleted and the current one stays. If the session keeps going, its next upload will be waiting for review again."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={discard} loading={busy}>
            Discard update
          </Button>
        </>
      }
    />
  );
}
