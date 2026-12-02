"use client";

import Link from "next/link";
import { useEffect } from "react";
import { reportClientError } from "@/components/error-forwarder";
import { Button, buttonClasses } from "@/components/ui/button";

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const digest =
    error instanceof Error && "digest" in error && typeof error.digest === "string"
      ? error.digest
      : null;
  // Client-side render errors stop at this boundary and never reach window "error".
  useEffect(() => reportClientError(error), [error]);
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-24 text-center">
      <p className="font-mono text-sm text-fg-subtle">500</p>
      <h1 className="text-2xl font-semibold tracking-tight">Something went wrong</h1>
      <p className="text-fg-muted">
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
