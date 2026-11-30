import { toTraceCard } from "@traces-host/core-server";
import Link from "next/link";
import { CopyCommand } from "@/components/copy-command";
import { HeroPreview } from "@/components/hero-preview";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { buttonClasses } from "@/components/ui/button";
import { cardClasses } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { ArrowRightIcon } from "@/components/ui/icons";
import { SectionHeader } from "@/components/ui/page-header";
import { formatInt, formatTokens } from "@/lib/format";
import { daysAgo } from "@/lib/search-params";
import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";

const STEPS = [
  {
    title: "Pick sessions",
    body: "The CLI finds your local Claude Code, Codex, Pi, OpenCode and Gemini CLI sessions and shows them in a terminal picker.",
  },
  {
    title: "Redact locally",
    body: "Secrets, PII, paths and names are redacted on your machine (rules, entropy and a local NER model). Raw sessions never leave it.",
  },
  {
    title: "Review the draft",
    body: "Uploads land as private drafts. Every redaction is highlighted, risk flags are explained, and you can redact more by hand.",
  },
  {
    title: "Publish under CC0",
    body: "Published traces are searchable, votable and downloadable. Votes feed reputation, which keeps low-quality traces out of datasets.",
  },
];

export default async function HomePage() {
  const services = await getServices();
  const viewer = await getViewerOrNull();
  const [stats, top] = await Promise.all([
    services.stats.siteStats(),
    services.search.search({ sort: "top", limit: 6, since: daysAgo(7) }, viewer),
  ]);
  const topItems = top.items.map(toTraceCard);
  const statItems = [
    { label: "Published traces", value: formatInt(stats.publishedTraces) },
    { label: "Contributors", value: formatInt(stats.contributors) },
    { label: "Tokens of agent work", value: formatTokens(stats.totalTokens) },
    { label: "Tool calls", value: formatTokens(stats.toolCalls) },
  ];

  return (
    <div className="flex flex-col gap-24 sm:gap-28">
      <section className="flex flex-col gap-14">
        <div className="grid items-center gap-12 lg:grid-cols-[1fr_minmax(0,27rem)] lg:gap-16">
          <div className="flex flex-col gap-6">
            <h1 className="max-w-xl text-display-small sm:text-[2.8125rem] sm:leading-[3.25rem]">
              The open library of coding-agent traces
            </h1>
            <p className="max-w-lg text-title-medium font-normal text-pretty text-on-surface-variant">
              Share real sessions from Claude Code, Codex, Pi, OpenCode and Gemini CLI. Redacted on
              your machine, reviewed by you, and curated by the community into datasets anyone can
              use.
            </p>
            <div className="flex flex-col gap-3 pt-2 sm:flex-row sm:items-center">
              <CopyCommand command="npx @traces-host/cli login" className="sm:w-80" />
              <Link href="/explore" className={buttonClasses({ size: "lg" })}>
                Explore traces
                <ArrowRightIcon />
              </Link>
            </div>
            <p className="text-body-medium text-on-surface-subtle">
              Then run{" "}
              <code className="font-mono text-on-surface-variant">npx @traces-host/cli</code> to
              pick sessions.{" "}
              <Link
                href="/docs/cli"
                className="text-on-surface-variant underline decoration-outline hover:text-on-surface"
              >
                Read the CLI guide
              </Link>
            </p>
          </div>
          <HeroPreview />
        </div>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {statItems.map((s) => (
            <div
              key={s.label}
              className="flex flex-col-reverse gap-1 rounded-md bg-surface-container-low px-4 py-4"
            >
              <dt className="text-body-medium text-on-surface-variant">{s.label}</dt>
              <dd className="text-headline-small tabular-nums sm:text-headline-medium">
                {s.value}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="how" className="flex flex-col gap-8">
        <SectionHeader
          id="how"
          title="How it works"
          description="From a local session to a public, reviewed trace in four steps."
        />
        <ol className="grid gap-x-8 gap-y-8 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((s, i) => (
            <li
              key={s.title}
              className={cardClasses({ variant: "filled", className: "flex flex-col gap-2 p-4" })}
            >
              <span className="font-mono text-label-medium text-primary tabular-nums">
                {String(i + 1).padStart(2, "0")}
              </span>
              <h3 className="text-title-medium">{s.title}</h3>
              <p className="text-body-medium text-on-surface-variant">{s.body}</p>
            </li>
          ))}
        </ol>
        <p className="text-body-medium text-on-surface-subtle">
          Redaction is thorough but automated, so review every draft. traces.host is provided as is;{" "}
          <Link href="/disclaimer" className="underline decoration-outline hover:text-on-surface">
            use it at your own risk
          </Link>
          .
        </p>
      </section>

      <section aria-labelledby="top" className="flex flex-col gap-5">
        <SectionHeader
          id="top"
          title="Top traces this week"
          actions={
            <Link
              href="/explore?sort=top"
              className={buttonClasses({ variant: "ghost", size: "sm" })}
            >
              View all <ArrowRightIcon />
            </Link>
          }
        />
        {topItems.length ? (
          <TraceList>
            {topItems.map((t) => (
              <li key={t.id}>
                <TraceCardView trace={t} />
              </li>
            ))}
          </TraceList>
        ) : (
          <EmptyState
            title="Nothing published this week yet"
            action={
              <Link href="/docs/cli" className={buttonClasses({ variant: "outline", size: "sm" })}>
                Share the first trace
              </Link>
            }
          />
        )}
      </section>
    </div>
  );
}
