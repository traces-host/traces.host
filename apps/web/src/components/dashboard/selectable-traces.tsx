"use client";

import type { CollectionSummary, TraceCard } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { addTracesToCollection, bulkSummary } from "@/components/collection/add-traces-dialog";
import { NewCollectionDialog } from "@/components/collection/new-collection-dialog";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { Button, Spinner } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { BookmarkPlusIcon } from "@/components/ui/icons";
import { Checkbox, Field, Select } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";
import { pluralize } from "@/lib/format";

/** Your traces with checkboxes and a bulk "Add to collection" action. */
export function SelectableTraces({ traces, username }: { traces: TraceCard[]; username: string }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [collections, setCollections] = useState<CollectionSummary[] | null>(null);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  useEffect(() => {
    if (!open || collections) return;
    api<{ items: CollectionSummary[] }>("/collections")
      .then((r) => {
        setCollections(r.items);
        setTarget((t) => t || r.items[0]?.id || "");
      })
      .catch((err) => {
        toast({
          title: "Could not load collections",
          description: errorMessage(err),
          tone: "error",
        });
        setOpen(false);
      });
  }, [open, collections, toast]);

  const allSelected = traces.length > 0 && traces.every((t) => selected.has(t.id));
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function submit(collectionId = target) {
    if (!collectionId || !selected.size) return;
    setBusy(true);
    try {
      const r = await addTracesToCollection(collectionId, [...selected]);
      toast({ title: bulkSummary(r), tone: r.added.length ? "success" : "default" });
      setOpen(false);
      setSelected(new Set());
      router.refresh();
    } catch (err) {
      toast({ title: "Could not add traces", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  const eligible = (t: TraceCard) => ["published", "draft", "processing"].includes(t.status);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-fg-muted">
          <Checkbox
            checked={allSelected}
            onChange={() =>
              setSelected(
                allSelected ? new Set() : new Set(traces.filter(eligible).map((t) => t.id)),
              )
            }
          />
          Select all on this page
        </label>
        <span className="flex-1" />
        <Button size="sm" variant="outline" disabled={!selected.size} onClick={() => setOpen(true)}>
          <BookmarkPlusIcon />
          Add {selected.size ? pluralize(selected.size, "trace") : "selected"} to collection…
        </Button>
      </div>
      <TraceList>
        {traces.map((t) => (
          <li key={t.id}>
            <TraceCardView
              trace={t}
              showStatus
              actions={
                eligible(t) ? (
                  <Checkbox
                    aria-label={`Select ${t.title || "untitled trace"}`}
                    checked={selected.has(t.id)}
                    onChange={() => toggle(t.id)}
                  />
                ) : undefined
              }
            />
          </li>
        ))}
      </TraceList>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={`Add ${pluralize(selected.size, "trace")} to a collection`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => submit()} loading={busy} disabled={!target}>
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
          <div className="flex flex-col gap-3">
            {collections.length ? (
              <Field label="Collection" htmlFor="bulk-col">
                <Select id="bulk-col" value={target} onChange={(e) => setTarget(e.target.value)}>
                  {collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.owner.username}/{c.name}
                      {c.role === "contributor" ? " (contributor)" : ""}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <p className="text-sm text-fg-muted">You don't have any collections yet.</p>
            )}
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => setCreating(true)}
            >
              New collection…
            </Button>
          </div>
        )}
      </Dialog>
      <NewCollectionDialog
        open={creating}
        onOpenChange={setCreating}
        username={username}
        onCreated={(c) => {
          setCollections((prev) => [{ ...c, role: "owner" }, ...(prev ?? [])]);
          setTarget(c.id);
        }}
      />
    </div>
  );
}
