"use client";

import type {
  CollectionSummary,
  NerAcknowledgementReason,
  ReportFormResponse,
} from "@traces-host/api-contract";
import { REPORT_CONTACT_MAX, REPORT_REASONS } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, buttonClasses, Spinner } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu, type MenuItem } from "@/components/ui/dropdown-menu";
import {
  BookmarkPlusIcon,
  ChevronDownIcon,
  DownloadIcon,
  EyeOffIcon,
  FlagIcon,
  MoreIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { Checkbox, FieldHint, Input, Label, Select, Textarea } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { ApiClientError, api, errorMessage } from "@/lib/api-client";
import { approxCredit, creditUsd } from "@/lib/credit";
import { REPORT_REASON_LABELS } from "@/lib/report-reasons";

const downloadHref = (
  id: string,
  format: string,
  opts: { includeReasoning?: boolean; placeholders?: boolean } = {},
) =>
  `/api/v1/traces/${encodeURIComponent(id)}/download?format=${format}${opts.includeReasoning === false ? "&includeReasoning=false" : ""}${opts.placeholders ? "&replacements=placeholders" : ""}`;

/**
 * Download menu: canonical traces.host/v1 or OpenAI chat format (302 → presigned URL). Redacted
 * values become realistic synthetic values by default; one entry keeps the placeholders.
 */
export function DownloadMenu({ traceId }: { traceId: string }) {
  return (
    <DropdownMenu
      label="Download trace"
      triggerClassName={buttonClasses({ variant: "outline", size: "sm" })}
      trigger={
        <>
          <DownloadIcon />
          Download
          <ChevronDownIcon className="-mr-1 h-3.5 w-3.5 text-fg-subtle" />
        </>
      }
      items={[
        { type: "label", label: "Training-ready (synthetic values)" },
        {
          label: "Canonical (traces.host/v1)",
          description: "Gzipped JSON with everything",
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
          href: downloadHref(traceId, "openai-chat", { includeReasoning: false }),
        },
        { type: "separator" },
        { type: "label", label: "As reviewed" },
        {
          label: "Canonical with placeholders",
          description: "Redactions kept as [REDACTED_…] placeholders",
          href: downloadHref(traceId, "canonical", { placeholders: true }),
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
  size?: "sm" | "icon-xs";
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
        aria-label={size === "icon-xs" ? "Add to collection" : undefined}
        title="Add to collection"
        onClick={() => (signedIn ? setOpen(true) : toast({ title: "Sign in to use collections" }))}
      >
        <BookmarkPlusIcon />
        {size === "sm" ? <span className="max-sm:sr-only">Collect</span> : null}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Add to collection"
        description="Group traces into a curated set you can share or export as a dataset."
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
                    {c.role === "contributor" ? `${c.owner.username}/${c.name} · ` : ""}
                    {c.title} ({c.itemCount}) {c.visibility === "private" ? "· private" : ""}
                  </option>
                ))}
                <option value="__new">New collection…</option>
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

interface ReportForm {
  token: string;
  /** Client time from which the server accepts the token. */
  readyAt: number;
}

async function fetchReportForm(traceId: string): Promise<ReportForm> {
  const r = await api<ReportFormResponse>(`/traces/${encodeURIComponent(traceId)}/report`);
  return { token: r.formToken, readyAt: Date.now() + r.minDelayMs };
}

/**
 * Report dialog (POST /api/v1/traces/:id/report). Leak reports from signed-in users may quarantine
 * immediately. Visitors who aren't signed in can report too (docs/plans/BETA_READINESS_PLAN.md
 * W8): the dialog fetches a form token when it opens, adds a hidden honeypot field and an
 * optional contact address, and the report always goes to the moderation queue.
 */
function ReportDialog({
  traceId,
  isOwner,
  signedIn,
  open,
  onOpenChange,
}: {
  traceId: string;
  isOwner: boolean;
  signedIn: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [reason, setReason] = useState<(typeof REPORT_REASONS)[number]>("pii_leak");
  const [details, setDetails] = useState("");
  const [contact, setContact] = useState("");
  const [website, setWebsite] = useState("");
  const [form, setForm] = useState<ReportForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  useEffect(() => {
    if (!open || signedIn) return;
    let cancelled = false;
    setForm(null);
    setFormError(null);
    fetchReportForm(traceId).then(
      (f) => !cancelled && setForm(f),
      (err) => !cancelled && setFormError(errorMessage(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [open, signedIn, traceId]);

  async function submit() {
    setBusy(true);
    try {
      let anonymous: { formToken: string; contact?: string; website?: string } | undefined;
      if (!signedIn) {
        if (!form) throw new Error("The form is still loading. Try again in a moment.");
        // The server refuses tokens younger than minDelayMs; a fast typist just waits a moment.
        const wait = form.readyAt - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        anonymous = {
          formToken: form.token,
          contact: contact.trim() || undefined,
          website: website || undefined,
        };
      }
      const r = await api<{ quarantined: boolean }>(
        `/traces/${encodeURIComponent(traceId)}/report`,
        { method: "POST", body: { reason, details: details.trim() || undefined, ...anonymous } },
      );
      toast({
        title: r.quarantined ? "Trace quarantined" : "Report sent",
        description: r.quarantined
          ? "It is hidden until a moderator reviews it."
          : "Thanks — a moderator will review it.",
        tone: "success",
      });
      onOpenChange(false);
      setDetails("");
      setContact("");
      if (r.quarantined) router.refresh();
    } catch (err) {
      toast({ title: "Report failed", description: errorMessage(err), tone: "error" });
      // An expired or rejected token: fetch a new one so sending again works.
      if (!signedIn && err instanceof ApiClientError && err.code === "bad_request")
        void fetchReportForm(traceId).then(setForm, () => undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={isOwner ? "Report a leak in your trace" : "Report this trace"}
      description={
        isOwner
          ? "Reporting your own trace for a PII or secret leak hides it immediately. You are never penalized for self-reports."
          : signedIn
            ? "Leak reports from trusted users hide the trace immediately; everything else goes to the moderation queue."
            : "You don't need an account to report a trace. Your report goes to the moderation queue, and leak reports are reviewed first."
      }
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={submit} loading={busy} disabled={!signedIn && !form}>
            Send report
          </Button>
        </>
      }
    >
      <div className="grid gap-5">
        <fieldset className="grid gap-1">
          <legend className="mb-2 text-[13px] font-medium">Reason</legend>
          {REPORT_REASONS.map((r) => (
            <label
              key={r}
              className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-bg-muted has-[:checked]:bg-bg-muted"
            >
              <input
                type="radio"
                name="reason"
                value={r}
                checked={reason === r}
                onChange={() => setReason(r)}
                className="accent-[var(--accent)]"
              />
              {REPORT_REASON_LABELS[r]}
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
        {formError ? (
          <p role="alert" className="text-sm text-danger-text">
            {formError}
          </p>
        ) : null}
        {signedIn ? null : (
          <div className="grid gap-1.5">
            <Label htmlFor="report-contact">Your email (optional)</Label>
            <Input
              id="report-contact"
              type="email"
              autoComplete="email"
              value={contact}
              maxLength={REPORT_CONTACT_MAX}
              onChange={(e) => setContact(e.target.value)}
              placeholder="you@example.com"
            />
            <FieldHint>
              Only if you want a moderator to be able to reach you about this report. It is never
              shown publicly and is deleted after the report is resolved. See the{" "}
              <a href="/privacy#personal-data-in-traces" className="underline">
                Privacy notice
              </a>
              .
            </FieldHint>
            {/* Honeypot: hidden from people and assistive tech; bots that fill every field get refused. */}
            <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
              <label htmlFor="report-website">Website</label>
              <input
                id="report-website"
                name="website"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** "Unpublishing takes back $X of the Traces Code credit this session earned." */
function CreditTakeback({ verb, micros }: { verb: string; micros: number }) {
  if (micros <= 0) return null;
  return (
    <p className="text-sm text-fg-muted">
      {verb} takes back {creditUsd(micros)} of the Traces Code credit this session earned.
    </p>
  );
}

/** Confirmation dialog for deleting a trace (DELETE /api/v1/traces/:id). */
function DeleteTraceDialog({
  traceId,
  redirectTo,
  creditMicros = 0,
  open,
  onOpenChange,
}: {
  traceId: string;
  redirectTo: string;
  /** Credit the delete takes back (Traces Code traces that earned some). */
  creditMicros?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function remove() {
    setBusy(true);
    try {
      await api(`/traces/${encodeURIComponent(traceId)}`, { method: "DELETE" });
      toast({ title: "Trace deleted", tone: "success" });
      onOpenChange(false);
      router.push(redirectTo);
      router.refresh();
    } catch (err) {
      toast({ title: "Delete failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Delete this trace?"
      description="This removes the trace, all its revisions and cached exports that contain it. It cannot be undone."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={remove} loading={busy}>
            Delete permanently
          </Button>
        </>
      }
    >
      {creditMicros > 0 ? <CreditTakeback verb="Deleting" micros={creditMicros} /> : null}
    </Dialog>
  );
}

/** Confirmation for unpublishing, shown only when it takes credit back (otherwise one click). */
function UnpublishDialog({
  creditMicros,
  onConfirm,
  open,
  onOpenChange,
}: {
  creditMicros: number;
  onConfirm: () => Promise<void>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  async function confirm() {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Unpublish this trace?"
      description="It becomes a private draft again. You can publish it again later."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={confirm} loading={busy}>
            Unpublish
          </Button>
        </>
      }
    >
      <CreditTakeback verb="Unpublishing" micros={creditMicros} />
    </Dialog>
  );
}

/**
 * Secondary trace actions behind a "more" button: report, and for owners unpublish / delete.
 * Keeps the trace header down to the frequent actions.
 */
export function TraceMoreMenu({
  traceId,
  signedIn,
  isOwner,
  published,
  credit,
}: {
  traceId: string;
  signedIn: boolean;
  isOwner: boolean;
  published: boolean;
  /** Owner only: Traces Code credit an unpublish / delete would take back (micro-USD). */
  credit?: { unpublishMicros: number; deleteMicros: number };
}) {
  const [dialog, setDialog] = useState<"report" | "delete" | "unpublish" | null>(null);
  const unpublishCredit = credit?.unpublishMicros ?? 0;
  const { toast } = useToast();
  const router = useRouter();

  async function unpublish() {
    try {
      await api(`/traces/${encodeURIComponent(traceId)}/unpublish`, { method: "POST" });
      toast({
        title: "Unpublished",
        description: "The trace is a private draft again.",
        tone: "success",
      });
      setDialog(null);
      router.push(`/drafts/${traceId}`);
      router.refresh();
    } catch (err) {
      toast({ title: "Unpublish failed", description: errorMessage(err), tone: "error" });
    }
  }

  const items: MenuItem[] = [];
  if (published)
    items.push({
      label: isOwner ? "Report a leak" : "Report",
      icon: <FlagIcon />,
      onSelect: () => setDialog("report"),
    });
  if (isOwner) {
    if (items.length) items.push({ type: "separator" });
    if (published)
      items.push({
        label: "Unpublish",
        description: "Back to a private draft",
        icon: <EyeOffIcon />,
        // Confirm first when it takes credit back; otherwise unpublishing stays one click.
        onSelect: () => (unpublishCredit > 0 ? setDialog("unpublish") : void unpublish()),
      });
    items.push({
      label: "Delete trace",
      icon: <TrashIcon />,
      danger: true,
      onSelect: () => setDialog("delete"),
    });
  }
  if (!items.length) return null;

  return (
    <>
      <DropdownMenu
        label="More actions"
        items={items}
        triggerClassName={buttonClasses({ variant: "ghost", size: "icon-sm" })}
        trigger={<MoreIcon className="h-[18px] w-[18px]" />}
      />
      <ReportDialog
        traceId={traceId}
        isOwner={isOwner}
        signedIn={signedIn}
        open={dialog === "report"}
        onOpenChange={(o) => setDialog(o ? "report" : null)}
      />
      {isOwner ? (
        <DeleteTraceDialog
          traceId={traceId}
          redirectTo="/dashboard/traces"
          creditMicros={credit?.deleteMicros}
          open={dialog === "delete"}
          onOpenChange={(o) => setDialog(o ? "delete" : null)}
        />
      ) : null}
      {isOwner && published && unpublishCredit > 0 ? (
        <UnpublishDialog
          creditMicros={unpublishCredit}
          onConfirm={unpublish}
          open={dialog === "unpublish"}
          onOpenChange={(o) => setDialog(o ? "unpublish" : null)}
        />
      ) : null}
    </>
  );
}

/**
 * The extra confirmation for a trace redacted without name detection (risk flag `ner_not_run` or
 * `ner_failed`) or with name detection on part of it only (`ner_budget_exceeded`): publishing it
 * sends `acknowledgeNerNotRun: true`.
 */
export function NerAcknowledgement({
  reason,
  checked,
  onChange,
  what = "this trace",
}: {
  reason: NerAcknowledgementReason;
  checked: boolean;
  onChange: (checked: boolean) => void;
  what?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-danger/40 p-3 text-sm leading-relaxed transition-colors has-[:checked]:border-accent/40 has-[:checked]:bg-accent-subtle/40">
      <Checkbox checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5" />
      {reason === "ner_not_run" ? (
        <span>
          Name detection didn&apos;t run on {what} when it was redacted, so names of people and
          organizations may remain. I have checked it for names myself.
        </span>
      ) : (
        <span>
          Name detection only partly ran on {what}: it had more text than the detector scans (about
          2 MB), so parts of it were checked by rules only and names of people and organizations may
          remain there. I have checked it for names myself.
        </span>
      )}
    </label>
  );
}

/** Publish dialog with the explicit CC0 confirmation (POST /api/v1/traces/:id/publish). */
export function PublishButton({
  traceId,
  disabled,
  disabledReason,
  credit,
  nerReason = null,
}: {
  traceId: string;
  disabled?: boolean;
  disabledReason?: string;
  /** Traces Code credit publishing would earn, computed on the server (micro-USD). */
  credit?: { micros: number; repayMicros: number };
  /**
   * Redacted without name detection, or with partial name detection (`nerAcknowledgementReason`
   * of the risk flags): publishing also needs NerAcknowledgement.
   */
  nerReason?: NerAcknowledgementReason | null;
}) {
  const [open, setOpen] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [nerAck, setNerAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function publish() {
    setBusy(true);
    try {
      await api(`/traces/${encodeURIComponent(traceId)}/publish`, {
        method: "POST",
        body: nerReason ? { acceptCc0: true, acknowledgeNerNotRun: true } : { acceptCc0: true },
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
      <Button size="sm" onClick={() => setOpen(true)} disabled={disabled} title={disabledReason}>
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
            <Button
              onClick={publish}
              loading={busy}
              disabled={!accepted || (nerReason !== null && !nerAck)}
            >
              Publish under CC0
            </Button>
          </>
        }
      >
        <div className="grid gap-4 text-sm">
          <ul className="list-disc space-y-1.5 pl-5 text-fg-muted marker:text-fg-subtle">
            <li>
              Check every highlighted redaction and the risk flags. Redaction is automated and can
              miss things.
            </li>
            <li>
              You can unpublish or delete later, but copies people already downloaded or exported
              cannot be recalled.
            </li>
          </ul>
          {credit && credit.micros > 0 ? <PublishCredit {...credit} /> : null}
          {nerReason ? (
            <NerAcknowledgement reason={nerReason} checked={nerAck} onChange={setNerAck} />
          ) : null}
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 leading-relaxed transition-colors has-[:checked]:border-accent/40 has-[:checked]:bg-accent-subtle/40">
            <Checkbox
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              I dedicate this trace to the public domain under{" "}
              <a
                className="font-medium text-fg underline decoration-border-strong hover:decoration-fg"
                href="https://creativecommons.org/publicdomain/zero/1.0/"
                target="_blank"
                rel="noopener noreferrer"
              >
                CC0-1.0
              </a>{" "}
              and confirm I have the right to share it. I have reviewed it and accept the{" "}
              <a
                className="font-medium text-fg underline decoration-border-strong hover:decoration-fg"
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

/** "Publishing earns about $X of Traces Code credit" (and how much of it repays debt). */
export function PublishCredit({
  micros,
  repayMicros,
  verb = "Publishing",
}: {
  micros: number;
  repayMicros: number;
  verb?: string;
}) {
  return (
    <p className="text-sm text-fg-muted">
      {verb} earns {approxCredit(micros)} of Traces Code credit
      {repayMicros > 0
        ? repayMicros >= micros
          ? ", all of it toward your debt."
          : ` (${creditUsd(repayMicros)} of it pays off your debt).`
        : "."}
    </p>
  );
}

/** Delete action for an owner's draft. */
export function DeleteTraceButton({
  traceId,
  redirectTo = "/dashboard/traces",
  creditMicros,
}: {
  traceId: string;
  redirectTo?: string;
  /** Credit the delete takes back (Traces Code traces that earned some). */
  creditMicros?: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="danger-ghost" size="sm" onClick={() => setOpen(true)}>
        <TrashIcon />
        Delete
      </Button>
      <DeleteTraceDialog
        traceId={traceId}
        redirectTo={redirectTo}
        creditMicros={creditMicros}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}
