"use client";

import { useState } from "react";
import { CopyCommand } from "@/components/copy-command";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { UploadIcon } from "@/components/ui/icons";

/** CLI commands that upload straight into a collection. */
export function uploadCommands(ref: string) {
  return {
    picker: `npx @traces-host/cli@latest upload --collection ${ref}`,
    sessions: `npx @traces-host/cli@latest upload <session…> --collection ${ref}`,
  };
}

/** "Upload here" button + dialog with ready-to-copy CLI commands (owner and contributors). */
export function UploadHereButton({ owner, name }: { owner: string; name: string }) {
  const [open, setOpen] = useState(false);
  const cmd = uploadCommands(`${owner}/${name}`);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <UploadIcon />
        Upload here
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Upload traces to this collection"
        description="Sessions are redacted on your machine, uploaded as private drafts (unless you publish) and added here once processed."
        className="max-w-xl"
      >
        <div className="flex flex-col gap-4 text-sm">
          <div className="flex flex-col gap-1.5">
            <p className="font-medium">Pick sessions interactively</p>
            <CopyCommand command={cmd.picker} />
          </div>
          <div className="flex flex-col gap-1.5">
            <p className="font-medium">Or name the sessions (see `traces list`)</p>
            <CopyCommand command={cmd.sessions} />
          </div>
          <p className="text-fg-muted">
            Drafts in a collection are only visible to you until you publish them. Already uploaded
            traces can be added from the Traces tab with “Add traces”.
          </p>
        </div>
      </Dialog>
    </>
  );
}
