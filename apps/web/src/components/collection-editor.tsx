"use client";

import type { CollectionDetail } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { Button, buttonClasses } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { ArrowDownIcon, ArrowUpIcon, MoreIcon, PencilIcon, TrashIcon } from "@/components/ui/icons";
import { Input, Label } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";

type Item = CollectionDetail["items"][number];

/** Moves an element one step; returns a new array (exported for tests). */
export function moveItem<T>(list: readonly T[], index: number, delta: -1 | 1): T[] {
  const to = index + delta;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return [...list];
  const next = [...list];
  const [it] = next.splice(index, 1);
  next.splice(to, 0, it as T);
  return next;
}

function NoteEditor({
  collectionId,
  item,
  onSaved,
  onCancel,
}: {
  collectionId: string;
  item: Item;
  onSaved: (note: string | null) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(item.note ?? "");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();

  async function save() {
    setBusy(true);
    const note = value.trim() || null;
    try {
      // Re-adding an existing item updates its note.
      await api(`/collections/${encodeURIComponent(collectionId)}/items`, {
        method: "POST",
        body: { traceId: item.trace.id, note },
      });
      onSaved(note);
    } catch (err) {
      toast({ title: "Note not saved", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2 border-t border-border bg-bg-subtle px-4 py-3">
      <Label htmlFor={`note-${item.trace.id}`} className="sr-only">
        Note
      </Label>
      <Input
        id={`note-${item.trace.id}`}
        autoFocus
        maxLength={500}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          if (e.key === "Escape") onCancel();
        }}
        placeholder="Why is this trace in the collection?"
      />
      <Button size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <Button size="sm" onClick={save} loading={busy}>
        Save
      </Button>
    </div>
  );
}

/**
 * Editable list for the owner (reorder, remove, notes) and contributors (remove and annotate only
 * the traces they added).
 */
export function CollectionEditor({
  collection,
  viewerId,
}: {
  collection: CollectionDetail;
  viewerId: string;
}) {
  const isOwner = collection.role === "owner";
  const canTouch = (item: Item) => isOwner || item.addedBy === viewerId;
  const [items, setItems] = useState<Item[]>(collection.items);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const { toast } = useToast();
  const router = useRouter();

  async function persistOrder(next: Item[], before: Item[]) {
    setItems(next);
    setSaving(true);
    try {
      await api(`/collections/${encodeURIComponent(collection.id)}/items`, {
        method: "PUT",
        body: { traceIds: next.map((i) => i.trace.id) },
      });
    } catch (err) {
      setItems(before);
      toast({ title: "Order not saved", description: errorMessage(err), tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  async function removeItem(traceId: string) {
    const before = items;
    setItems(items.filter((i) => i.trace.id !== traceId));
    try {
      await api(
        `/collections/${encodeURIComponent(collection.id)}/items/${encodeURIComponent(traceId)}`,
        { method: "DELETE" },
      );
      router.refresh();
    } catch (err) {
      setItems(before);
      toast({ title: "Not removed", description: errorMessage(err), tone: "error" });
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {items.length ? (
        <TraceList ordered>
          {items.map((item, i) => (
            <li key={item.trace.id}>
              <TraceCardView
                trace={item.trace}
                note={item.note}
                showStatus={item.trace.status !== "published"}
                actions={
                  <>
                    <span className="mr-1 w-6 text-right font-mono text-xs text-fg-subtle tabular-nums">
                      {i + 1}
                    </span>
                    {isOwner ? (
                      <>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Move up"
                          disabled={i === 0 || saving}
                          onClick={() => persistOrder(moveItem(items, i, -1), items)}
                        >
                          <ArrowUpIcon />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Move down"
                          disabled={i === items.length - 1 || saving}
                          onClick={() => persistOrder(moveItem(items, i, 1), items)}
                        >
                          <ArrowDownIcon />
                        </Button>
                      </>
                    ) : null}
                    {canTouch(item) ? (
                      <DropdownMenu
                        label="Item actions"
                        triggerClassName={buttonClasses({
                          variant: "ghost",
                          size: "icon-xs",
                        })}
                        trigger={<MoreIcon />}
                        items={[
                          {
                            label: item.note ? "Edit note" : "Add note",
                            icon: <PencilIcon />,
                            onSelect: () => setEditing(item.trace.id),
                          },
                          {
                            label: "Remove from collection",
                            icon: <TrashIcon />,
                            danger: true,
                            onSelect: () => void removeItem(item.trace.id),
                          },
                        ]}
                      />
                    ) : null}
                  </>
                }
              />
              {editing === item.trace.id ? (
                <NoteEditor
                  collectionId={collection.id}
                  item={item}
                  onCancel={() => setEditing(null)}
                  onSaved={(note) => {
                    setEditing(null);
                    setItems((cur) =>
                      cur.map((x) => (x.trace.id === item.trace.id ? { ...x, note } : x)),
                    );
                  }}
                />
              ) : null}
            </li>
          ))}
        </TraceList>
      ) : (
        <EmptyState title="This collection is empty">
          Use “Add traces”, “Upload here”, or “Collect” on any trace in Explore.
        </EmptyState>
      )}
      <p className="h-5 text-xs text-fg-subtle" aria-live="polite">
        {saving ? "Saving order…" : ""}
      </p>
    </div>
  );
}
