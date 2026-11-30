"use client";

import "./globals.css";

/** Last-resort boundary (replaces the root layout when it fails). */
export default function GlobalError({ error }: { error: unknown }) {
  const digest =
    error instanceof Error && "digest" in error && typeof error.digest === "string"
      ? error.digest
      : null;
  return (
    <html lang="en">
      <body>
        <main className="mx-auto flex max-w-lg flex-col items-center gap-4 px-4 py-24 text-center">
          <p className="font-mono text-label-large text-primary">500</p>
          <h1 className="text-headline-medium">traces.host is having trouble</h1>
          <p className="text-body-large text-on-surface-variant">
            Please try again in a moment{digest ? ` (ref ${digest})` : ""}.
          </p>
          <a href="/" className="font-medium underline">
            Go home
          </a>
        </main>
      </body>
    </html>
  );
}
