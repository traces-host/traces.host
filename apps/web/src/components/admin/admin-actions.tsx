"use client";

import { useState } from "react";
import {
  BanUserDialog,
  HideCollectionDialog,
  QuarantineTraceDialog,
  RecomputePricingDialog,
  RemoveTraceDialog,
  RestoreTraceDialog,
  VoidTraceVotesByIdDialog,
  VoidVotesDialog,
} from "@/components/admin/admin-dialogs";
import { AdminForm } from "@/components/admin/admin-form";
import { Button, buttonClasses } from "@/components/ui/button";
import { DropdownMenu, type MenuItem } from "@/components/ui/dropdown-menu";
import { MoreIcon } from "@/components/ui/icons";

function MoreMenu({ label, items }: { label: string; items: MenuItem[] }) {
  if (!items.length) return null;
  return (
    <DropdownMenu
      label={label}
      items={items}
      triggerClassName={buttonClasses({ variant: "ghost", size: "icon-sm" })}
      trigger={<MoreIcon className="h-[18px] w-[18px]" />}
    />
  );
}

/** Actions for every pending report on one trace (or one report whose trace is gone). */
export function ReportGroupActions({
  reportIds,
  trace,
  author,
  canBanAuthor,
  defaultQuarantineNote,
  defaultRemovalReason,
}: {
  reportIds: string[];
  trace: { id: string; title: string; status: string; restoresTo: "published" | "draft" } | null;
  author: { username: string; banned: boolean } | null;
  canBanAuthor: boolean;
  defaultQuarantineNote: string;
  defaultRemovalReason: string;
}) {
  const [dialog, setDialog] = useState<"quarantine" | "restore" | "remove" | "ban" | "void" | null>(
    null,
  );
  const toggle = (d: NonNullable<typeof dialog>) => (o: boolean) => setDialog(o ? d : null);
  const n = reportIds.length;
  const ids = reportIds.join(",");
  const live = trace && trace.status !== "removed";
  // Dismissing reports doesn't lift a quarantine; restoring does both.
  const quarantined = trace?.status === "quarantined";
  const menu: MenuItem[] = [];
  if (trace) menu.push({ label: "Open trace", href: `/t/${trace.id}` });
  if (live) menu.push({ label: "Void votes on trace…", onSelect: () => setDialog("void") });
  if (author && canBanAuthor && !author.banned)
    menu.push(
      { type: "separator" },
      { label: `Ban @${author.username}…`, danger: true, onSelect: () => setDialog("ban") },
    );

  return (
    <div className="flex flex-wrap items-center gap-2">
      {quarantined ? (
        <Button variant="outline" size="sm" onClick={() => setDialog("restore")}>
          Restore…
        </Button>
      ) : (
        <AdminForm
          op="resolve"
          hidden={{ reportIds: ids, resolution: "dismissed" }}
          submitLabel={n > 1 ? `Dismiss all ${n}` : "Dismiss"}
        />
      )}
      <AdminForm
        op="resolve"
        hidden={{ reportIds: ids, resolution: "actioned" }}
        submitLabel="Mark actioned"
        variant="ghost"
      />
      <div className="ml-auto flex items-center gap-2">
        {trace && (trace.status === "published" || trace.status === "draft") ? (
          <Button variant="outline" size="sm" onClick={() => setDialog("quarantine")}>
            Quarantine…
          </Button>
        ) : null}
        {live ? (
          <Button variant="danger-outline" size="sm" onClick={() => setDialog("remove")}>
            Remove…
          </Button>
        ) : null}
        <MoreMenu label="More report actions" items={menu} />
      </div>
      {trace ? (
        <>
          <QuarantineTraceDialog
            traceId={trace.id}
            title={trace.title}
            defaultNote={defaultQuarantineNote}
            open={dialog === "quarantine"}
            onOpenChange={toggle("quarantine")}
          />
          <RestoreTraceDialog
            traceId={trace.id}
            title={trace.title}
            restoresTo={trace.restoresTo}
            pendingReports={n}
            open={dialog === "restore"}
            onOpenChange={toggle("restore")}
          />
          <RemoveTraceDialog
            traceId={trace.id}
            title={trace.title}
            defaultReason={defaultRemovalReason}
            open={dialog === "remove"}
            onOpenChange={toggle("remove")}
          />
          <VoidVotesDialog
            target={{ traceId: trace.id, title: trace.title }}
            open={dialog === "void"}
            onOpenChange={toggle("void")}
          />
        </>
      ) : null}
      {author ? (
        <BanUserDialog
          username={author.username}
          open={dialog === "ban"}
          onOpenChange={toggle("ban")}
        />
      ) : null}
    </div>
  );
}

/** Restore / remove for one quarantined trace. */
export function QuarantineActions({
  trace,
  restoresTo,
  pendingReports,
  defaultRemovalReason,
}: {
  trace: { id: string; title: string };
  restoresTo: "published" | "draft";
  pendingReports: number;
  defaultRemovalReason: string;
}) {
  const [dialog, setDialog] = useState<"restore" | "remove" | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" onClick={() => setDialog("restore")}>
        Restore…
      </Button>
      <Button variant="danger-outline" size="sm" onClick={() => setDialog("remove")}>
        Remove…
      </Button>
      <RestoreTraceDialog
        traceId={trace.id}
        title={trace.title}
        restoresTo={restoresTo}
        pendingReports={pendingReports}
        open={dialog === "restore"}
        onOpenChange={(o) => setDialog(o ? "restore" : null)}
      />
      <RemoveTraceDialog
        traceId={trace.id}
        title={trace.title}
        defaultReason={defaultRemovalReason}
        open={dialog === "remove"}
        onOpenChange={(o) => setDialog(o ? "remove" : null)}
      />
    </div>
  );
}

/** Ban / unban and vote voiding for one user row. */
export function UserActions({
  username,
  banned,
  isSelf,
}: {
  username: string;
  banned: boolean;
  isSelf: boolean;
}) {
  const [dialog, setDialog] = useState<"ban" | "void" | null>(null);
  if (isSelf) return <span className="text-xs text-fg-subtle">You</span>;
  return (
    <div className="flex items-center gap-1.5">
      {banned ? (
        <AdminForm op="unban" hidden={{ username }} submitLabel="Unban" />
      ) : (
        <Button variant="danger-outline" size="sm" onClick={() => setDialog("ban")}>
          Ban…
        </Button>
      )}
      <MoreMenu
        label={`More actions for @${username}`}
        items={[
          ...(banned
            ? []
            : [{ label: "View profile", href: `/u/${encodeURIComponent(username)}` }]),
          { label: "Void votes cast…", onSelect: () => setDialog("void") },
        ]}
      />
      <BanUserDialog
        username={username}
        open={dialog === "ban"}
        onOpenChange={(o) => setDialog(o ? "ban" : null)}
      />
      <VoidVotesDialog
        target={{ username }}
        open={dialog === "void"}
        onOpenChange={(o) => setDialog(o ? "void" : null)}
      />
    </div>
  );
}

export function RecomputePricingButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} className="self-start">
        Recompute stale estimates…
      </Button>
      <RecomputePricingDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

export function VoidTraceVotesButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)} className="self-start">
        Void votes on a trace…
      </Button>
      <VoidTraceVotesByIdDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

export function CollectionModerationActions({
  collectionId,
  title,
  hidden,
}: {
  collectionId: string;
  title: string;
  hidden: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex items-center gap-1.5">
      {hidden ? (
        <AdminForm op="unhideCollection" hidden={{ collectionId }} submitLabel="Unhide" />
      ) : (
        <Button variant="danger-outline" size="sm" onClick={() => setOpen(true)}>
          Hide…
        </Button>
      )}
      <HideCollectionDialog
        collectionId={collectionId}
        title={title}
        open={open}
        onOpenChange={setOpen}
      />
    </div>
  );
}
