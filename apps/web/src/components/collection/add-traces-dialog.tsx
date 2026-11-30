"use client";

import type { BulkAddItemsResponse, MyTracesResponse, TraceCard } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { StatusBadge } from "@/components/trace/trace-card";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { PlusIcon, SearchIcon } from "@/components/ui/icons";
import { Checkbox, Input, Label } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";
import { formatRelative, formatTokens, pluralize } from "@/lib/format";

const SKIP_LABELS: Record<string, string> = {
  already_added: "already in the collection",
  not_found: "not available",
  full: "collection is full",
};

/** Human summary of a bulk add ("Added 3 traces; 1 already in the collection"). */
export function bulkSummary(r: Pick<BulkAddItemsResponse, "added" | "skipped">): string {
  const counts = new Map<string, number>();
  for (const s of r.skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  const skipped = [...counts].map(([reason, n]) => `${n} ${SKIP_LABELS[reason] ?? reason}`);
  return [`Added ${pluralize(r.added.length, "trace")}`, ...skipped].join("; ");
}

/** Bulk-adds traces to a collection; shared by the collection page and the dashboard. */
export async function addTracesToCollection(
  collectionId: string,
  traceIds: string[],
): Promise<BulkAddItemsResponse> {
  return api<BulkAddItemsResponse>(`/collections/${encodeURIComponent(collectionId)}/items/bulk`, {
    method: "POST",
    body: { traceIds },
  });
}

/**
 * "Add traces" button + picker over your own uploads (GET /me/traces, drafts included), with
 * multi-select and one bulk POST.
 */
export function AddTracesButton({
  collectionId,
  existingIds,
}: {
  collectionId: string;
  existingIds: string[];
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<TraceCard[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();
  const existing = useMemo(() => new Set(existingIds), [existingIds]);

  const load = useCallback(
    async (after: string | null) => {
      setLoading(true);
      try {
        const qs = new URLSearchParams({ status: "published,draft,processing", limit: "50" });
        if (after) qs.set("cursor", after);
        const page = await api<MyTracesResponse>(`/me/traces?${qs.toString()}`);
        setItems((prev) => {
          const seen = new Set(prev.map((t) => t.id));
          return [...prev, ...page.items.filter((t) => !seen.has(t.id))];
        });
        setCursor(page.nextCursor);
        setLoaded(true);
      } catch (err) {
        toast({
          title: "Could not load your traces",
          description: errorMessage(err),
          tone: "error",
        });
      } finally {
        setLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    if (open && !loaded && !loading) void load(null);
  }, [open, loaded, loading, load]);

  useEffect(() => {
    if (!open) {
      setSelected(new Set());
      setFilter("");
    }
  }, [open]);

  const q = filter.trim().toLowerCase();
  const visible = items.filter(
    (t) =>
      !existing.has(t.id) &&
      (!q ||
        t.title.toLowerCase().includes(q) ||
        t.agent.includes(q) ||
        (t.primaryModel ?? "").toLowerCase().includes(q)),
  );
  const allVisibleSelected = visible.length > 0 && visible.every((t) => selected.has(t.id));

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit() {
    if (!selected.size) return;
    setBusy(true);
    try {
      const r = await addTracesToCollection(collectionId, [...selected]);
      toast({ title: bulkSummary(r), tone: r.added.length ? "success" : "default" });
      setOpen(false);
      setItems([]);
      setLoaded(false);
      setCursor(null);
      router.refresh();
    } catch (err) {
      toast({ title: "Could not add traces", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <PlusIcon />
        Add traces
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Add your traces"
        description="Pick from your uploads. Drafts stay visible only to you until you publish them."
        className="max-w-2xl"
        footer={
          <>
            <span className="mr-auto text-sm text-fg-muted tabular-nums">
              {pluralize(selected.size, "trace")} selected
            </span>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={submit} loading={busy} disabled={!selected.size}>
              Add {selected.size ? selected.size : ""}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Label htmlFor="add-traces-filter" className="sr-only">
                Filter your traces
              </Label>
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-subtle" />
              <Input
                id="add-traces-filter"
                type="search"
                placeholder="Filter by title, agent or model"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="pl-9"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={!visible.length}
              onClick={() =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  for (const t of visible) {
                    if (allVisibleSelected) next.delete(t.id);
                    else next.add(t.id);
                  }
                  return next;
                })
              }
            >
              {allVisibleSelected ? "Select none" : "Select all"}
            </Button>
          </div>
          <ul className="flex max-h-[50dvh] flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border">
            {visible.map((t) => (
              <li key={t.id}>
                <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5 hover:bg-bg-subtle">
                  <Checkbox
                    className="mt-0.5"
                    checked={selected.has(t.id)}
                    onChange={() => toggle(t.id)}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {t.title || "Untitled trace"}
                      </span>
                      {t.status !== "published" ? <StatusBadge status={t.status} /> : null}
                    </span>
                    <span className="text-xs text-fg-subtle">
                      {t.agent} · {formatTokens(t.totalTokens)} tokens ·{" "}
                      {formatRelative(t.publishedAt ?? t.createdAt)}
                    </span>
                  </span>
                </label>
              </li>
            ))}
            {loaded && !visible.length ? (
              <li className="px-3 py-6 text-center text-sm text-fg-subtle">
                {items.length
                  ? "Nothing to add here (everything matching is already in the collection)."
                  : "You haven't uploaded any traces yet."}
              </li>
            ) : null}
            {!loaded ? (
              <li className="px-3 py-6 text-center text-sm text-fg-subtle">Loading…</li>
            ) : null}
          </ul>
          {cursor ? (
            <Button
              variant="outline"
              size="sm"
              className="self-center"
              loading={loading}
              onClick={() => load(cursor)}
            >
              Load more
            </Button>
          ) : null}
        </div>
      </Dialog>
    </>
  );
}
