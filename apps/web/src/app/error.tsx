"use client";

import Link from "next/link";
import { Button, buttonClasses } from "@/components/ui/button";

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const digest =
    error instanceof Error && "digest" in error && typeof error.digest === "string"
      ? error.digest
      : null;
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-24 text-center">
      <p className="font-mono text-label-large text-primary">500</p>
      <h1 className="text-headline-medium">Something went wrong</h1>
      <p className="text-body-large text-on-surface-variant">
        An unexpected error occurred. It has been logged{digest ? ` (ref ${digest})` : ""}.
      </p>
      <div className="mt-3 flex gap-2">
        <Button onClick={() => retry()}>Try again</Button>
        <Link href="/" className={buttonClasses({ variant: "outline" })}>
          Home
        </Link>
      </div>
    </div>
  );
}
