"use client";

import { useId } from "react";
import { AdminDialog } from "@/components/admin/admin-form";
import { REMOVAL_OPTIONS } from "@/components/admin/admin-labels";
import { Field, Input, Select, Textarea } from "@/components/ui/input";

interface Controlled {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function NoteField({
  label = "Note",
  hint,
  required = false,
  defaultValue,
  placeholder,
}: {
  label?: string;
  hint?: string;
  required?: boolean;
  defaultValue?: string;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <Field
      label={
        <>
          {label}
          {required ? null : <span className="font-normal text-fg-subtle"> (optional)</span>}
        </>
      }
      htmlFor={id}
      hint={hint ?? "Saved in the audit log."}
    >
      <Textarea
        id={id}
        name="note"
        required={required}
        maxLength={500}
        rows={3}
        defaultValue={defaultValue}
        placeholder={placeholder}
        className="min-h-20"
      />
    </Field>
  );
}

function TraceName({ title }: { title: string }) {
  return <span className="font-medium text-fg">“{title || "Untitled trace"}”</span>;
}

export function QuarantineTraceDialog({
  traceId,
  title,
  defaultNote,
  ...c
}: Controlled & { traceId: string; title: string; defaultNote?: string }) {
  return (
    <AdminDialog
      {...c}
      op="quarantine"
      hidden={{ traceId }}
      title="Quarantine trace"
      description={
        <>
          Hides <TraceName title={title} /> from everyone except its author and admins until it is
          restored or removed. Exports that include it are invalidated.
        </>
      }
      submitLabel="Quarantine"
    >
      <NoteField
        label="Reason"
        required
        defaultValue={defaultNote}
        hint="Shown in the quarantine list and saved in the audit log."
      />
    </AdminDialog>
  );
}

export function RestoreTraceDialog({
  traceId,
  title,
  restoresTo,
  pendingReports,
  ...c
}: Controlled & {
  traceId: string;
  title: string;
  restoresTo: "published" | "draft";
  pendingReports: number;
}) {
  return (
    <AdminDialog
      {...c}
      op="restore"
      hidden={{ traceId }}
      title="Restore trace"
      description={
        <>
          Moves <TraceName title={title} /> back to{" "}
          {restoresTo === "published" ? "published (public again)" : "the author's drafts"} and
          clears any verification block.
          {pendingReports > 0
            ? ` ${pendingReports === 1 ? "Its pending report is" : `All ${pendingReports} pending reports are`} dismissed.`
            : ""}
        </>
      }
      submitLabel="Restore"
    >
      <NoteField hint="Used as the resolution note on dismissed reports." />
    </AdminDialog>
  );
}

export function RemoveTraceDialog({
  traceId,
  title,
  defaultReason = "other",
  ...c
}: Controlled & { traceId: string; title: string; defaultReason?: string }) {
  const id = useId();
  return (
    <AdminDialog
      {...c}
      op="remove"
      hidden={{ traceId }}
      title="Remove trace"
      description={
        <>
          <TraceName title={title} /> will return 404 for everyone but admins, and every pending
          report on it is marked actioned. This can&apos;t be undone here.
        </>
      }
      submitLabel="Remove trace"
      submitVariant="danger"
    >
      <Field label="Reason" htmlFor={id}>
        <Select id={id} name="reason" defaultValue={defaultReason}>
          {REMOVAL_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
      </Field>
      <NoteField />
    </AdminDialog>
  );
}

export function BanUserDialog({ username, ...c }: Controlled & { username: string }) {
  return (
    <AdminDialog
      {...c}
      op="ban"
      hidden={{ username }}
      title={`Ban @${username}`}
      description="They can no longer upload, vote or report. Their profile and traces disappear from the site and their votes stop counting. You can unban them later."
      submitLabel="Ban user"
      submitVariant="danger"
    >
      <NoteField label="Reason" required placeholder="e.g. repeated spam uploads" />
    </AdminDialog>
  );
}

export function VoidVotesDialog({
  target,
  ...c
}: Controlled & { target: { username: string } | { traceId: string; title: string } }) {
  const byUser = "username" in target;
  return (
    <AdminDialog
      {...c}
      op={byUser ? "voidUserVotes" : "voidTraceVotes"}
      hidden={byUser ? { username: target.username } : { traceId: target.traceId }}
      title={byUser ? `Void votes cast by @${target.username}` : "Void votes on trace"}
      description={
        byUser ? (
          "Deletes every vote this user has cast. The traces they voted on, and those traces' authors, are re-scored."
        ) : (
          <>
            Deletes every vote on <TraceName title={target.title} />, then re-scores it and its
            author.
          </>
        )
      }
      submitLabel="Void votes"
      submitVariant="danger"
    >
      <NoteField />
    </AdminDialog>
  );
}

/** Void votes on a trace by id (for traces that aren't in any queue). */
export function VoidTraceVotesByIdDialog(c: Controlled) {
  const id = useId();
  return (
    <AdminDialog
      {...c}
      op="voidTraceVotes"
      title="Void votes on a trace"
      description="Deletes every vote on the trace, then re-scores it and its author."
      submitLabel="Void votes"
      submitVariant="danger"
    >
      <Field label="Trace id" htmlFor={id} hint="The id at the end of the trace URL, /t/<id>.">
        <Input
          id={id}
          name="traceId"
          required
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
        />
      </Field>
      <NoteField />
    </AdminDialog>
  );
}

export function RecomputePricingDialog(c: Controlled) {
  return (
    <AdminDialog
      {...c}
      op="recomputePricing"
      title="Recompute cost estimates"
      description="Queues a job that re-estimates every trace priced with an older price list. It runs in the background and is safe to repeat."
      submitLabel="Queue recompute"
    />
  );
}

export function HideCollectionDialog({
  collectionId,
  title,
  ...c
}: Controlled & { collectionId: string; title: string }) {
  return (
    <AdminDialog
      {...c}
      op="hideCollection"
      hidden={{ collectionId }}
      title="Hide collection"
      description={
        <>
          <span className="font-medium text-fg">“{title}”</span> disappears from Explore, profiles
          and its public page. The owner still sees it, with a notice.
        </>
      }
      submitLabel="Hide collection"
      submitVariant="danger"
    >
      <NoteField required hint="Saved in the audit log." placeholder="Why is it hidden?" />
    </AdminDialog>
  );
}
