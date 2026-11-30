"use client";

import { useState } from "react";
import { NewCollectionDialog } from "@/components/collection/new-collection-dialog";
import { Button } from "@/components/ui/button";
import { PlusIcon } from "@/components/ui/icons";

/** "New collection" button + dialog, then opens the collection. */
export function NewCollectionButton({ username }: { username?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <PlusIcon />
        New collection
      </Button>
      <NewCollectionDialog open={open} onOpenChange={setOpen} username={username} />
    </>
  );
}
