import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";

export default function NotFound() {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-24 text-center">
      <p className="font-mono text-label-large text-primary">404</p>
      <h1 className="text-headline-medium">Nothing here</h1>
      <p className="text-body-large text-on-surface-variant">
        This page doesn&apos;t exist, or it&apos;s private, unpublished or was removed.
      </p>
      <div className="mt-3 flex gap-2">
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
