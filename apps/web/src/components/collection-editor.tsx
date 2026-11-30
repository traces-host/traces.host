"use client";

import type { CollectionDetail, CollectionSummary } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { Button, buttonClasses } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { ArrowDownIcon, ArrowUpIcon, MoreIcon, PencilIcon, TrashIcon } from "@/components/ui/icons";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/input";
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

/** Collection settings dialog (PATCH/DELETE /api/v1/collections/:id). */
export function CollectionSettingsButton({ collection }: { collection: CollectionDetail }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(collection.title);
  const [description, setDescription] = useState(collection.description ?? "");
  const [visibility, setVisibility] = useState(collection.visibility);
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy("save");
    try {
      await api<CollectionSummary>(`/collections/${encodeURIComponent(collection.id)}`, {
        method: "PATCH",
        body: { title: title.trim(), description: description.trim() || null, visibility },
      });
      toast({ title: "Collection updated", tone: "success" });
      setOpen(false);
      router.refresh();
    } catch (err) {
      toast({ title: "Save failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    try {
      await api(`/collections/${encodeURIComponent(collection.id)}`, { method: "DELETE" });
      toast({ title: "Collection deleted", tone: "success" });
      router.push("/dashboard/collections");
      router.refresh();
    } catch (err) {
      toast({ title: "Delete failed", description: errorMessage(err), tone: "error" });
      setBusy(null);
    }
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <PencilIcon />
        Edit
      </Button>
      <Dialog open={open} onOpenChange={setOpen} title="Edit collection">
        <form onSubmit={save} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="col-title">Title</Label>
            <Input
              id="col-title"
              required
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="col-desc">Description</Label>
            <Textarea
              id="col-desc"
              maxLength={2000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="col-vis">Visibility</Label>
            <Select
              id="col-vis"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as typeof visibility)}
            >
              <option value="public">Public — listed on your profile</option>
              <option value="private">Private — only you</option>
            </Select>
            <FieldHint>
              Private collections can still contain only public traces (or your own drafts).
            </FieldHint>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-2">
            {confirmDelete ? (
              <>
                <span className="text-body-medium text-error">Delete for good?</span>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  onClick={remove}
                  loading={busy === "delete"}
                >
                  Yes, delete
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmDelete(false)}
                >
                  No
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="danger-ghost"
                size="sm"
                onClick={() => setConfirmDelete(true)}
              >
                Delete collection
              </Button>
            )}
            <span className="flex-1" />
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy === "save"}>
              Save
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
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
    <div className="flex items-center gap-2 border-t border-outline-variant bg-surface-container-low px-4 py-3">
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

/** Owner view of a collection: reorder (PUT /items), remove, notes, settings. */
export function CollectionEditor({ collection }: { collection: CollectionDetail }) {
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
                    <span className="mr-1 w-6 text-right font-mono text-label-medium text-on-surface-subtle tabular-nums">
                      {i + 1}
                    </span>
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
          Use “Add to collection” on any trace in Explore.
        </EmptyState>
      )}
      <p className="h-5 text-body-small text-on-surface-subtle" aria-live="polite">
        {saving ? "Saving order…" : ""}
      </p>
    </div>
  );
}
