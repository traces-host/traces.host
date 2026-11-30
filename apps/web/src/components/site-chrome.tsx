import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";
import { GitHubIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { getViewer } from "@/server/auth";
import { type DrawerDestination, NavDrawer } from "./nav-drawer";
import { NavLink } from "./nav-link";
import { type ThemeChoice, ThemeToggle } from "./theme-toggle";
import { UserMenu } from "./user-menu";

/**
 * Site chrome: an M3 small top app bar (destinations inline from the medium breakpoint, a modal
 * navigation drawer below it) and the footer.
 */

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
      <circle cx="18.5" cy="17" r="2.5" fill="var(--md-primary)" />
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
        traces<span className="font-normal text-on-surface-subtle">.host</span>
      </span>
    </span>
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
  const destinations: DrawerDestination[] = [
    { href: "/explore", label: "Explore", icon: "explore" },
    { href: "/docs", label: "Docs", icon: "docs" },
    ...(viewer
      ? ([
          { href: "/drafts", label: "Drafts", icon: "drafts" },
          { href: "/dashboard/traces", label: "Dashboard", icon: "dashboard", match: "/dashboard" },
        ] satisfies DrawerDestination[])
      : []),
  ];
  return (
    <header className="top-app-bar sticky top-0 z-40">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50 focus:rounded-full focus:bg-surface-container-high focus:px-4 focus:py-2.5 focus:text-label-large focus:shadow-elevation-2"
      >
        Skip to content
      </a>
      <div className="mx-auto flex h-16 max-w-6xl items-center gap-1 px-2 sm:px-4">
        <NavDrawer destinations={destinations} className="md:hidden" />
        <Link
          href="/"
          className="mr-2 flex h-10 items-center rounded-full px-2 md:mr-4"
          aria-label="traces.host home"
        >
          <Wordmark className="text-title-medium font-semibold" />
        </Link>
        <nav aria-label="Main" className="hidden items-center gap-1 md:flex">
          {destinations.map((d) => (
            <NavLink key={d.href} href={d.href} match={d.match}>
              {d.label}
            </NavLink>
          ))}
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
            <Link
              href="/sign-in"
              className={buttonClasses({ variant: "secondary", size: "sm", className: "ml-1" })}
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
    <footer className="mt-24 bg-surface-container-low">
      <div className="mx-auto flex max-w-6xl flex-col gap-10 px-4 py-12 sm:flex-row sm:justify-between sm:px-6">
        <div className="flex max-w-xs flex-col gap-3">
          <Wordmark className="text-title-small font-semibold" />
          <p className="text-body-medium text-on-surface-variant">
            Coding-agent traces, redacted locally and dedicated to the public domain under CC0.
            Provided as is; use at your own risk.
          </p>
        </div>
        <nav aria-label="Footer" className="grid grid-cols-3 gap-x-12 gap-y-2 text-body-medium">
          {FOOTER_GROUPS.map((g) => (
            <div key={g.title} className="flex flex-col gap-3">
              <p className="text-title-small text-on-surface">{g.title}</p>
              {g.links.map((l) =>
                l.plain ? (
                  <a
                    key={l.href}
                    href={l.href}
                    className="text-on-surface-variant hover:text-on-surface hover:underline"
                  >
                    {l.label}
                  </a>
                ) : (
                  <Link
                    key={l.href}
                    href={l.href}
                    className="text-on-surface-variant hover:text-on-surface hover:underline"
                  >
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
