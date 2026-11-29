import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";

export default function NotFound() {
  return (
    <div className="mx-auto flex max-w-lg flex-col items-center gap-4 py-24 text-center">
      <p className="font-mono text-sm text-accent-text">404</p>
      <h1 className="text-3xl font-semibold tracking-tight">Nothing here</h1>
      <p className="text-fg-muted">
        This page doesn&apos;t exist, or it&apos;s private, unpublished or was removed.
      </p>
      <div className="flex gap-2">
        <Link href="/explore" className={buttonClasses()}>
          Explore traces
        </Link>
        <Link href="/" className={buttonClasses({ variant: "outline" })}>
          Home
        </Link>
      </div>
    </div>
  );
}
