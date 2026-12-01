import { toCollectionSummary } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { CopyCommand } from "@/components/copy-command";
import { PageHeader } from "@/components/ui/page-header";
import { UploadCommandBuilder } from "@/components/upload-command-builder";
import { getViewer } from "@/server/auth";
import { getServices } from "@/server/context";

export const metadata: Metadata = {
  title: "Upload traces",
  description:
    "Upload coding-agent sessions to traces.host with the CLI: redacted on your machine, optionally straight into a collection.",
};

type Props = { searchParams: Promise<{ collection?: string | string[] }> };

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-4">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-bg-muted text-sm font-semibold tabular-nums">
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
        <h2 className="font-medium">{title}</h2>
        {children}
      </div>
    </li>
  );
}

export default async function UploadPage({ searchParams }: Props) {
  const sp = await searchParams;
  const initial = typeof sp.collection === "string" ? sp.collection : undefined;
  const authed = await getViewer();
  const collections = authed
    ? (await (await getServices()).collections.listWritable(authed.viewer)).map((c) =>
        toCollectionSummary(c.collection, c.owner, c),
      )
    : [];

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-8">
      <PageHeader
        title="Upload traces"
        description="The traces CLI finds sessions from Claude Code, Codex, Gemini CLI, OpenCode, Pi and Traces Code, redacts secrets and personal data on your machine, and uploads them as private drafts."
      />
      <ol className="flex flex-col gap-7">
        <Step n={1} title="Sign in from the terminal">
          <CopyCommand command="npx @traces-host/cli@latest login" />
          <p className="text-sm text-fg-muted">Needs Node.js 22 or newer.</p>
        </Step>
        <Step n={2} title="Pick sessions and upload">
          <UploadCommandBuilder
            collections={collections}
            username={authed?.user.username ?? null}
            initial={initial}
          />
          <p className="text-sm text-fg-muted">
            With <code className="font-mono text-[13px]">--collection</code>, every uploaded trace
            is added to that collection once processed. You need to own it or be a contributor.
            {authed ? null : (
              <>
                {" "}
                <Link href="/sign-in?redirect_url=/upload" className="font-medium underline">
                  Sign in
                </Link>{" "}
                to pick one of your collections here.
              </>
            )}
          </p>
        </Step>
        <Step n={3} title="Review and publish">
          <p className="text-sm text-fg-muted">
            Drafts show up in{" "}
            <Link href="/drafts" className="font-medium underline">
              Drafts
            </Link>
            . Check the redactions, then publish (CC0-1.0). Inside a collection, drafts are only
            visible to you until published.
          </p>
        </Step>
      </ol>
      <p className="text-sm text-fg-subtle">
        More options (non-interactive uploads, CI tokens, redaction settings) are in the{" "}
        <Link href="/docs/cli" className="underline hover:text-fg">
          CLI docs
        </Link>
        .
      </p>
    </div>
  );
}
