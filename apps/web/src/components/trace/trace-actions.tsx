"use client";

import type { CollectionSummary } from "@traces-host/api-contract";
import { REPORT_REASONS } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, buttonClasses, Spinner } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Checkbox, FieldHint, Input, Label, Select, Textarea } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";

const downloadHref = (id: string, format: string, includeReasoning = true) =>
  `/api/v1/traces/${encodeURIComponent(id)}/download?format=${format}${includeReasoning ? "" : "&includeReasoning=false"}`;

/** Download menu: canonical traces.host/v1 or OpenAI chat format (302 → presigned URL). */
export function DownloadMenu({ traceId }: { traceId: string }) {
  return (
    <DropdownMenu
      label="Download trace"
      triggerClassName={buttonClasses({ variant: "outline", size: "sm" })}
      trigger={
        <>
          <svg viewBox="0 0 20 20" className="h-4 w-4" fill="currentColor" aria-hidden="true">
            <path d="M10.75 2.75a.75.75 0 0 0-1.5 0v8.69L6.28 8.47a.75.75 0 0 0-1.06 1.06l4.25 4.25a.75.75 0 0 0 1.06 0l4.25-4.25a.75.75 0 1 0-1.06-1.06l-2.97 2.97V2.75Z" />
            <path d="M3.5 12.75a.75.75 0 0 0-1.5 0v2.5A2.75 2.75 0 0 0 4.75 18h10.5A2.75 2.75 0 0 0 18 15.25v-2.5a.75.75 0 0 0-1.5 0v2.5c0 .69-.56 1.25-1.25 1.25H4.75c-.69 0-1.25-.56-1.25-1.25v-2.5Z" />
          </svg>
          Download
        </>
      }
      items={[
        { type: "label", label: "Format" },
        {
          label: "Canonical (traces.host/v1)",
          description: "Gzipped JSON, the full trace",
          href: downloadHref(traceId, "canonical"),
        },
        {
          label: "OpenAI chat",
          description: "messages[] with tool_calls, reasoning kept",
          href: downloadHref(traceId, "openai-chat"),
        },
        {
          label: "OpenAI chat, no reasoning",
          description: "Reasoning blocks dropped",
          href: downloadHref(traceId, "openai-chat", false),
        },
      ]}
    />
  );
}

/** "Add to collection" dialog: pick one of your collections (or create one) and add the trace. */
export function AddToCollection({
  traceId,
  signedIn,
  size = "sm",
}: {
  traceId: string;
  signedIn: boolean;
  size?: "sm" | "icon-sm";
}) {
  const [open, setOpen] = useState(false);
  const [collections, setCollections] = useState<CollectionSummary[] | null>(null);
  const [selected, setSelected] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  useEffect(() => {
    if (!open || collections) return;
    api<{ items: CollectionSummary[] }>("/collections")
      .then((r) => {
        setCollections(r.items);
        setSelected(r.items[0]?.id ?? "__new");
      })
      .catch((err) => {
        toast({
          title: "Could not load your collections",
          description: errorMessage(err),
          tone: "error",
        });
        setOpen(false);
      });
  }, [open, collections, toast]);

  async function submit() {
    setBusy(true);
    try {
      let id = selected;
      if (selected === "__new") {
        const c = await api<CollectionSummary>("/collections", {
          method: "POST",
          body: { title: newTitle.trim(), visibility: "public" },
        });
        id = c.id;
      }
      await api(`/collections/${encodeURIComponent(id)}/items`, {
        method: "POST",
        body: { traceId, note: note.trim() || null },
      });
      toast({ title: "Added to collection", tone: "success" });
      setOpen(false);
      setCollections(null);
      setNote("");
      setNewTitle("");
      router.refresh();
    } catch (err) {
      toast({
        title: "Could not add to collection",
        description: errorMessage(err),
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        variant="outline"
        size={size}
        aria-label={size === "icon-sm" ? "Add to collection" : undefined}
        title="Add to collection"
        onClick={() => (signedIn ? setOpen(true) : toast({ title: "Sign in to use collections" }))}
      >
        <svg viewBox="0 0 20 20" className="h-4 w-4" fill="currentColor" aria-hidden="true">
          <path d="M10.75 4.75a.75.75 0 0 0-1.5 0v4.5h-4.5a.75.75 0 0 0 0 1.5h4.5v4.5a.75.75 0 0 0 1.5 0v-4.5h4.5a.75.75 0 0 0 0-1.5h-4.5v-4.5Z" />
        </svg>
        {size === "sm" ? "Collect" : null}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Add to collection"
        description="Collections can be public or private and exported as zip datasets."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={submit}
              loading={busy}
              disabled={!collections || (selected === "__new" && !newTitle.trim())}
            >
              Add
            </Button>
          </>
        }
      >
        {!collections ? (
          <p className="flex items-center gap-2 text-sm text-fg-muted">
            <Spinner /> Loading collections…
          </p>
        ) : (
          <div className="grid gap-4">
            <div className="grid gap-1.5">
              <Label htmlFor="col-select">Collection</Label>
              <Select
                id="col-select"
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
              >
                {collections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title} ({c.itemCount}) {c.visibility === "private" ? "· private" : ""}
                  </option>
                ))}
                <option value="__new">+ New collection…</option>
              </Select>
            </div>
            {selected === "__new" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="col-title">New collection title</Label>
                <Input
                  id="col-title"
                  value={newTitle}
                  maxLength={120}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="e.g. Great debugging sessions"
                />
                <FieldHint>
                  Created as public. You can make it private from the collection page.
                </FieldHint>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="col-note">Note (optional)</Label>
              <Input
                id="col-note"
                value={note}
                maxLength={500}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Why this trace is here"
              />
            </div>
          </div>
        )}
      </Dialog>
    </>
  );
}

const REASON_LABELS: Record<(typeof REPORT_REASONS)[number], string> = {
  pii_leak: "Personal information leak",
  secret_leak: "Secret / credential leak",
  low_quality: "Low quality",
  spam: "Spam",
  malicious: "Malicious content",
  other: "Other",
};

/** Report dialog (POST /api/v1/traces/:id/report). Leak reports may quarantine immediately. */
export function ReportButton({
  traceId,
  signedIn,
  isOwner,
}: {
  traceId: string;
  signedIn: boolean;
  isOwner: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<(typeof REPORT_REASONS)[number]>("pii_leak");
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function submit() {
    setBusy(true);
    try {
      const r = await api<{ quarantined: boolean }>(
        `/traces/${encodeURIComponent(traceId)}/report`,
        { method: "POST", body: { reason, details: details.trim() || undefined } },
      );
      toast({
        title: r.quarantined ? "Trace quarantined" : "Report sent",
        description: r.quarantined
          ? "It is hidden until a moderator reviews it."
          : "Thanks — a moderator will review it.",
        tone: "success",
      });
      setOpen(false);
      setDetails("");
      if (r.quarantined) router.refresh();
    } catch (err) {
      toast({ title: "Report failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => (signedIn ? setOpen(true) : toast({ title: "Sign in to report" }))}
      >
        <svg viewBox="0 0 20 20" className="h-4 w-4" fill="currentColor" aria-hidden="true">
          <path d="M3.5 2.75a.75.75 0 0 0-1.5 0v14.5a.75.75 0 0 0 1.5 0v-4.392l1.657-.348a6.449 6.449 0 0 1 4.271.572 7.948 7.948 0 0 0 5.965.524l2.078-.64A.75.75 0 0 0 18 12.25v-8.5a.75.75 0 0 0-.904-.734l-2.38.501a7.25 7.25 0 0 1-4.186-.363l-.502-.2a8.75 8.75 0 0 0-5.053-.439l-1.475.31V2.75Z" />
        </svg>
        {isOwner ? "Report leak" : "Report"}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={isOwner ? "Report a leak in your trace" : "Report this trace"}
        description={
          isOwner
            ? "Reporting your own trace for a PII or secret leak hides it immediately. You are never penalized for self-reports."
            : "Leak reports from trusted users hide the trace immediately; everything else goes to the moderation queue."
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={submit} loading={busy}>
              Send report
            </Button>
          </>
        }
      >
        <div className="grid gap-4">
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">Reason</legend>
            {REPORT_REASONS.map((r) => (
              <label key={r} className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="reason"
                  value={r}
                  checked={reason === r}
                  onChange={() => setReason(r)}
                  className="accent-[var(--accent)]"
                />
                {REASON_LABELS[r]}
              </label>
            ))}
          </fieldset>
          <div className="grid gap-1.5">
            <Label htmlFor="report-details">Details (optional)</Label>
            <Textarea
              id="report-details"
              value={details}
              maxLength={2000}
              onChange={(e) => setDetails(e.target.value)}
              placeholder="Where is the problem? Don't paste the leaked value itself."
            />
          </div>
        </div>
      </Dialog>
    </>
  );
}

/** Publish dialog with the explicit CC0 confirmation (POST /api/v1/traces/:id/publish). */
export function PublishButton({
  traceId,
  disabled,
  disabledReason,
}: {
  traceId: string;
  disabled?: boolean;
  disabledReason?: string;
}) {
  const [open, setOpen] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function publish() {
    setBusy(true);
    try {
      await api(`/traces/${encodeURIComponent(traceId)}/publish`, {
        method: "POST",
        body: { acceptCc0: true },
      });
      toast({
        title: "Published",
        description: "Your trace is now public under CC0-1.0.",
        tone: "success",
      });
      setOpen(false);
      router.push(`/t/${traceId}`);
      router.refresh();
    } catch (err) {
      toast({ title: "Publish failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={disabled} title={disabledReason}>
        Publish…
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Publish this trace"
        description="Published traces are public, searchable and downloadable by anyone."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={publish} loading={busy} disabled={!accepted}>
              Publish under CC0
            </Button>
          </>
        }
      >
        <div className="grid gap-3 text-sm">
          <ul className="list-disc space-y-1 pl-5 text-fg-muted">
            <li>
              Check every highlighted redaction and the risk flags. Redaction is automated and can
              miss things.
            </li>
            <li>
              You can unpublish or delete later, but copies people already downloaded or exported
              cannot be recalled.
            </li>
          </ul>
          <label className="flex items-start gap-2 rounded-lg border border-border bg-bg-subtle p-3">
            <Checkbox
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              I dedicate this trace to the public domain under{" "}
              <a
                className="text-accent-text underline"
                href="https://creativecommons.org/publicdomain/zero/1.0/"
                target="_blank"
                rel="noopener noreferrer"
              >
                CC0-1.0
              </a>{" "}
              and confirm I have the right to share it. I have reviewed it and accept the{" "}
              <a
                className="text-accent-text underline"
                href="/disclaimer"
                target="_blank"
                rel="noopener noreferrer"
              >
                disclaimer
              </a>
              .
            </span>
          </label>
        </div>
      </Dialog>
    </>
  );
}

/** Unpublish (back to draft) and delete actions for owners. */
export function OwnerActions({
  traceId,
  published,
  redirectTo = "/dashboard/traces",
}: {
  traceId: string;
  published: boolean;
  redirectTo?: string;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<"unpublish" | "delete" | null>(null);
  const { toast } = useToast();
  const router = useRouter();

  async function unpublish() {
    setBusy("unpublish");
    try {
      await api(`/traces/${encodeURIComponent(traceId)}/unpublish`, { method: "POST" });
      toast({
        title: "Unpublished",
        description: "The trace is a private draft again.",
        tone: "success",
      });
      router.push(`/drafts/${traceId}`);
      router.refresh();
    } catch (err) {
      toast({ title: "Unpublish failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    try {
      await api(`/traces/${encodeURIComponent(traceId)}`, { method: "DELETE" });
      toast({ title: "Trace deleted", tone: "success" });
      setConfirm(false);
      router.push(redirectTo);
      router.refresh();
    } catch (err) {
      toast({ title: "Delete failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-wrap gap-2">
      {published ? (
        <Button variant="outline" size="sm" onClick={unpublish} loading={busy === "unpublish"}>
          Unpublish
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        className="text-danger-text"
        onClick={() => setConfirm(true)}
      >
        Delete
      </Button>
      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Delete this trace?"
        description="This removes the trace, all its revisions and cached exports that contain it. It cannot be undone."
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={remove} loading={busy === "delete"}>
              Delete permanently
            </Button>
          </>
        }
      />
    </div>
  );
}
