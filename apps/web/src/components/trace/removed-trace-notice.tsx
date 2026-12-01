"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Dialog } from "@/components/ui/dialog";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";
import { formatDate } from "@/lib/format";

const REASON_LABELS: Record<string, string> = {
  spam: "spam",
  malicious: "malicious content",
  pii: "personal information",
  copyright: "a copyright complaint",
  other: "a breach of the Terms",
};

export interface RemovedTraceNoticeProps {
  id: string;
  title: string;
  reason: string | null;
  removedAt: string;
  purgeAfter: string;
  legalHold: boolean;
  contentPurgedAt: string | null;
}

/** What the owner sees instead of their trace after a moderator removed it. */
export function RemovedTraceNotice(props: RemovedTraceNoticeProps) {
  const reason = props.reason ? (REASON_LABELS[props.reason] ?? props.reason) : null;
  return (
    <article className="mx-auto flex max-w-3xl flex-col gap-6">
      <PageHeader
        title={props.title || "Removed trace"}
        description={`Removed by a moderator on ${formatDate(props.removedAt)}`}
      />
      <Callout tone="danger" role="note" title="This trace was removed">
        <p>
          A moderator removed this trace{reason ? ` for ${reason}` : ""}. It is hidden from
          everyone, including you, and the session can&apos;t be uploaded again. If you think this
          was a mistake, see{" "}
          <Link href="/terms#moderation" className="underline">
            how to ask for a review
          </Link>
          .
        </p>
      </Callout>
      {props.contentPurgedAt ? (
        <p className="text-sm text-fg-muted">
          Its content was deleted on {formatDate(props.contentPurgedAt)}. Only a record of the
          removal remains.
        </p>
      ) : props.legalHold ? (
        <p className="text-sm text-fg-muted">
          Its content is on legal hold and is kept until the hold is lifted. You can&apos;t delete
          it yourself while the hold applies; see the{" "}
          <Link href="/privacy#retention" className="underline">
            Privacy notice
          </Link>
          .
        </p>
      ) : (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-fg-muted">
            Its content will be deleted automatically on {formatDate(props.purgeAfter)}. You can
            delete it now instead. A record of the removal stays either way.
          </p>
          <PurgeButton traceId={props.id} />
        </div>
      )}
    </article>
  );
}

function PurgeButton({ traceId }: { traceId: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function purge() {
    setBusy(true);
    try {
      await api(`/traces/${encodeURIComponent(traceId)}`, { method: "DELETE" });
      toast({ title: "Content deleted", tone: "success" });
      setOpen(false);
      router.refresh();
    } catch (err) {
      toast({ title: "Delete failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="danger-outline" size="sm" onClick={() => setOpen(true)}>
        Delete content now…
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Delete this trace's content?"
        description="This permanently deletes the trace's content, title, description and tags. A record of the removal remains. It cannot be undone."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={purge} loading={busy}>
              Delete content
            </Button>
          </>
        }
      />
    </>
  );
}
