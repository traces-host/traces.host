import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";
import { getViewer } from "@/server/auth";
import { type ThemeChoice, ThemeToggle } from "./theme-toggle";
import { UserMenu } from "./user-menu";

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <rect width="64" height="64" rx="14" fill="#ea580c" />
      <text
        x="32"
        y="32"
        dy="0.35em"
        textAnchor="middle"
        fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
        fontSize="26"
        fontWeight="600"
        fill="#ffffff"
      >
        TH
      </text>
    </svg>
  );
}

export async function SiteHeader({ theme }: { theme: ThemeChoice }) {
  let viewer: Awaited<ReturnType<typeof getViewer>> = null;
  try {
    viewer = await getViewer();
  } catch (err) {
    // Header must render even if the DB is briefly unavailable.
    console.error("[header] viewer lookup failed", err);
  }
  return (
    <header className="sticky top-0 z-40 border-b border-border bg-bg/85 backdrop-blur supports-[backdrop-filter]:bg-bg/70">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-bg focus:px-3 focus:py-2 focus:shadow-card"
      >
        Skip to content
      </a>
      <div className="mx-auto flex h-14 max-w-7xl items-center gap-2 px-4 sm:px-6">
        <Link
          href="/"
          className="mr-2 flex items-center gap-2 font-semibold tracking-tight"
          aria-label="traces.host home"
        >
          <Logo className="h-7 w-7" />
          <span className="hidden sm:inline">traces.host</span>
        </Link>
        <nav aria-label="Main" className="flex items-center gap-0.5 text-sm">
          <Link
            href="/explore"
            className="rounded-md px-2.5 py-1.5 text-fg-muted hover:bg-bg-muted hover:text-fg"
          >
            Explore
          </Link>
          <Link
            href="/docs"
            className="rounded-md px-2.5 py-1.5 text-fg-muted hover:bg-bg-muted hover:text-fg"
          >
            Docs
          </Link>
          {viewer ? (
            <>
              <Link
                href="/drafts"
                className="hidden rounded-md px-2.5 py-1.5 text-fg-muted hover:bg-bg-muted hover:text-fg sm:inline"
              >
                Drafts
              </Link>
              <Link
                href="/dashboard/traces"
                className="hidden rounded-md px-2.5 py-1.5 text-fg-muted hover:bg-bg-muted hover:text-fg md:inline"
              >
                Dashboard
              </Link>
            </>
          ) : null}
        </nav>
        <div className="ml-auto flex items-center gap-1">
          <ThemeToggle initial={theme} />
          {viewer ? (
            <UserMenu
              username={viewer.user.username}
              avatarUrl={viewer.user.avatarUrl}
              isAdmin={viewer.viewer.role === "admin"}
            />
          ) : (
            <Link href="/sign-in" className={buttonClasses({ size: "sm" })}>
              Sign in with GitHub
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="mt-24 border-t border-border">
      <div className="mx-auto grid max-w-7xl gap-6 px-4 py-10 text-sm text-fg-muted sm:grid-cols-[1fr_auto] sm:px-6">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2 font-semibold text-fg">
            <Logo className="h-5 w-5" /> traces.host
          </div>
          <p className="max-w-md">
            A public library of coding-agent traces, redacted locally and dedicated to the public
            domain (CC0). Use at your own risk.
          </p>
        </div>
        <nav aria-label="Footer" className="grid grid-cols-2 gap-x-10 gap-y-1.5 sm:grid-cols-3">
          <Link href="/explore" className="hover:text-fg">
            Explore
          </Link>
          <Link href="/docs/cli" className="hover:text-fg">
            CLI
          </Link>
          <Link href="/docs/format" className="hover:text-fg">
            Format spec
          </Link>
          <Link href="/docs/redaction" className="hover:text-fg">
            Redaction
          </Link>
          <Link href="/docs/api" className="hover:text-fg">
            REST API
          </Link>
          <a href="/schema/v1.json" className="hover:text-fg">
            JSON Schema
          </a>
          <Link href="/terms" className="hover:text-fg">
            Terms
          </Link>
          <Link href="/privacy" className="hover:text-fg">
            Privacy
          </Link>
          <Link href="/disclaimer" className="hover:text-fg">
            Disclaimer
          </Link>
        </nav>
      </div>
    </footer>
  );
}
