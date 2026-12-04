import { headers } from "next/headers";
import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";
import { GitHubIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { getViewer } from "@/server/auth";
import { reportError } from "@/server/error-sink";
import { CreateMenu } from "./create-menu";
import { NavLink } from "./nav-link";
import { type ThemeChoice, ThemeToggle } from "./theme-toggle";
import { UserMenu } from "./user-menu";

/** The traces.host mark: a path from a start node to an (accent) end node. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden="true">
      <path
        d="M6 8.5V12a5 5 0 0 0 5 5h4.5"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
      />
      <circle cx="6" cy="5.5" r="2.5" fill="currentColor" />
      <circle cx="18.5" cy="17" r="2.5" fill="var(--accent)" />
    </svg>
  );
}

export function Wordmark({
  className,
  textClassName,
}: {
  className?: string;
  textClassName?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-2 font-semibold tracking-tight", className)}>
      <LogoMark className="h-[22px] w-[22px]" />
      <span className={textClassName}>
        traces<span className="font-normal text-fg-subtle">.host</span>
      </span>
    </span>
  );
}

/**
 * Request header that clerkMiddleware (src/proxy.ts) adds and Clerk's `auth()` requires. The
 * proxy matcher skips static-looking paths (`/config.js`, `/backup.zip`), so the 404 pages that
 * scanners get there render this header without it, and `auth()` would throw.
 */
const CLERK_AUTH_STATUS_HEADER = "x-clerk-auth-status";

export async function SiteHeader({ theme }: { theme: ThemeChoice }) {
  let viewer: Awaited<ReturnType<typeof getViewer>> = null;
  // Without the proxy there is no Clerk context: show the header signed out.
  if ((await headers()).has(CLERK_AUTH_STATUS_HEADER)) {
    try {
      viewer = await getViewer();
    } catch (err) {
      // Header must render even if the DB is briefly unavailable.
      reportError(err, { label: "[header] viewer lookup failed" });
    }
  }
  return (
    <header className="sticky top-0 z-40 border-b border-border bg-header backdrop-blur-md">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-bg focus:px-3 focus:py-2 focus:shadow-overlay"
      >
        Skip to content
      </a>
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-1 px-4 sm:px-6">
        <Link
          href="/"
          className="mr-2 flex items-center rounded-md sm:mr-4"
          aria-label="traces.host home"
        >
          <Wordmark className="text-[15px]" textClassName="hidden sm:inline" />
        </Link>
        <nav aria-label="Main" className="flex items-center">
          <NavLink href="/explore">Explore</NavLink>
          <NavLink href="/docs">Docs</NavLink>
          <NavLink href="/code">
            <span className="sm:hidden">Code</span>
            <span className="hidden sm:inline">Traces Code</span>
          </NavLink>
          {viewer ? (
            <>
              <NavLink href="/drafts" className="hidden sm:inline-flex">
                Drafts
              </NavLink>
              <NavLink
                href="/dashboard/traces"
                match="/dashboard"
                className="hidden md:inline-flex"
              >
                Dashboard
              </NavLink>
            </>
          ) : null}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          {viewer ? <CreateMenu username={viewer.user.username} /> : null}
          <ThemeToggle initial={theme} />
          {viewer ? (
            <UserMenu
              username={viewer.user.username}
              avatarUrl={viewer.user.avatarUrl}
              isAdmin={viewer.viewer.role === "admin"}
            />
          ) : (
            <Link
              href="/sign-in"
              className={buttonClasses({ variant: "outline", size: "sm" })}
              aria-label="Sign in with GitHub"
            >
              <GitHubIcon />
              Sign in
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}

const FOOTER_GROUPS: {
  title: string;
  links: { href: string; label: string; plain?: boolean }[];
}[] = [
  {
    title: "Library",
    links: [
      { href: "/explore", label: "Explore" },
      { href: "/explore/collections", label: "Collections" },
      { href: "/upload", label: "Upload" },
      { href: "/code", label: "Traces Code" },
      { href: "/docs", label: "Docs" },
      { href: "/docs/cli", label: "CLI" },
      { href: "/docs/redaction", label: "Redaction" },
    ],
  },
  {
    title: "Developers",
    links: [
      { href: "/docs/format", label: "Format spec" },
      { href: "/docs/api", label: "REST API" },
      { href: "/schema/v1.json", label: "JSON Schema", plain: true },
      { href: "/docs/llms.txt", label: "llms.txt", plain: true },
    ],
  },
  {
    title: "Legal",
    links: [
      { href: "/terms", label: "Terms" },
      { href: "/privacy", label: "Privacy" },
      { href: "/disclaimer", label: "Disclaimer" },
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="mt-24 border-t border-border">
      <div className="mx-auto flex max-w-6xl flex-col gap-10 px-4 py-12 sm:flex-row sm:justify-between sm:px-6">
        <div className="flex max-w-xs flex-col gap-3">
          <Wordmark className="text-sm" />
          <p className="text-[13px] leading-5 text-fg-subtle">
            Coding-agent traces, redacted locally and dedicated to the public domain under CC0.
            Provided as is; use at your own risk.
          </p>
        </div>
        <nav aria-label="Footer" className="grid grid-cols-3 gap-x-12 gap-y-2 text-[13px]">
          {FOOTER_GROUPS.map((g) => (
            <div key={g.title} className="flex flex-col gap-2.5">
              <p className="font-medium text-fg">{g.title}</p>
              {g.links.map((l) =>
                l.plain ? (
                  <a key={l.href} href={l.href} className="text-fg-muted hover:text-fg">
                    {l.label}
                  </a>
                ) : (
                  <Link key={l.href} href={l.href} className="text-fg-muted hover:text-fg">
                    {l.label}
                  </Link>
                ),
              )}
            </div>
          ))}
        </nav>
      </div>
    </footer>
  );
}
