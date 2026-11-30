"use client";

import type { CollectionSummary } from "@traces-host/api-contract";
import { useState } from "react";
import { NewCollectionDialog } from "@/components/collection/new-collection-dialog";
import { uploadCommands } from "@/components/collection/upload-here";
import { CopyCommand } from "@/components/copy-command";
import { Button } from "@/components/ui/button";
import { PlusIcon } from "@/components/ui/icons";
import { Checkbox, Field, Select } from "@/components/ui/input";

/** Builds the `traces upload` command for a chosen collection (or none). */
export function UploadCommandBuilder({
  collections,
  username,
  initial,
}: {
  collections: CollectionSummary[];
  username: string | null;
  initial?: string;
}) {
  const [list, setList] = useState(collections);
  const refOf = (c: CollectionSummary) => `${c.owner.username}/${c.name}`;
  const [selected, setSelected] = useState(
    initial && collections.some((c) => refOf(c) === initial) ? initial : "",
  );
  const [publish, setPublish] = useState(false);
  const [creating, setCreating] = useState(false);

  const base = selected ? uploadCommands(selected).picker : "npx @traces-host/cli@latest upload";
  const command = publish ? `${base} --publish` : base;

  return (
    <div className="flex flex-col gap-4">
      {username ? (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Upload into" htmlFor="upload-col" className="min-w-60 flex-1">
            <Select id="upload-col" value={selected} onChange={(e) => setSelected(e.target.value)}>
              <option value="">No collection</option>
              {list.map((c) => (
                <option key={c.id} value={refOf(c)}>
                  {refOf(c)}
                  {c.role === "contributor" ? " (contributor)" : ""}
                </option>
              ))}
            </Select>
          </Field>
          <Button variant="outline" onClick={() => setCreating(true)}>
            <PlusIcon />
            New collection
          </Button>
          <NewCollectionDialog
            open={creating}
            onOpenChange={setCreating}
            username={username}
            onCreated={(c) => {
              setList((prev) => [{ ...c, role: "owner" }, ...prev]);
              setSelected(refOf(c));
            }}
          />
        </div>
      ) : null}
      <label className="flex items-center gap-2 text-sm text-fg-muted">
        <Checkbox checked={publish} onChange={(e) => setPublish(e.target.checked)} />
        Publish immediately (public, CC0-1.0) instead of private drafts
      </label>
      <CopyCommand command={command} />
    </div>
  );
}
