"use client";

import { useState } from "react";
import { NewCollectionDialog } from "@/components/collection/new-collection-dialog";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { ListIcon, PlusIcon, UploadIcon } from "@/components/ui/icons";

/** Header "+" menu: create a collection, or learn how to upload traces. */
export function CreateMenu({ username }: { username: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <DropdownMenu
        label="Create new"
        triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-fg-muted ring-1 ring-border transition-colors hover:bg-bg-muted hover:text-fg"
        trigger={<PlusIcon />}
        items={[
          { type: "label", label: "Create new" },
          {
            label: "New collection",
            description: "A dataset-style set of traces",
            icon: <ListIcon />,
            onSelect: () => setOpen(true),
          },
          {
            label: "Upload traces",
            description: "From your coding agents, via the CLI",
            icon: <UploadIcon />,
            href: "/upload",
          },
        ]}
      />
      <NewCollectionDialog open={open} onOpenChange={setOpen} username={username} />
    </>
  );
}
