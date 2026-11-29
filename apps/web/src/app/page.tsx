import { toTraceCard } from "@traces-host/core-server";
import Link from "next/link";
import { CopyCommand } from "@/components/copy-command";
import { TraceCardView } from "@/components/trace/trace-card";
import { buttonClasses } from "@/components/ui/button";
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

  return (
    <div className="flex flex-col gap-20">
      <section className="grid items-center gap-10 pt-6 lg:grid-cols-[1.1fr_0.9fr]">
        <div className="flex flex-col gap-6">
          <p className="inline-flex w-fit items-center gap-2 rounded-full border border-border bg-bg-subtle px-3 py-1 text-xs text-fg-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" /> Open dataset
            · CC0-1.0
          </p>
          <h1 className="text-4xl leading-[1.1] font-semibold tracking-tight text-balance sm:text-5xl">
            The open library of <span className="text-accent-text">coding-agent traces</span>
          </h1>
          <p className="max-w-xl text-lg text-pretty text-fg-muted">
            Share real sessions from Claude Code, Codex, Pi, OpenCode and Gemini CLI — redacted on
            your machine, reviewed by you, and curated by the community into datasets anyone can
            use.
          </p>
          <div className="flex flex-col gap-3">
            <CopyCommand command="npx @traces-host/cli login" className="max-w-md" />
            <p className="text-sm text-fg-subtle">
              Then run{" "}
              <code className="rounded bg-bg-muted px-1 font-mono">npx @traces-host/cli</code> to
              pick sessions.{" "}
              <Link href="/docs/cli" className="text-accent-text underline">
                CLI guide
              </Link>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/explore" className={buttonClasses({ size: "lg" })}>
              Explore traces
            </Link>
            <Link href="/docs/format" className={buttonClasses({ size: "lg", variant: "outline" })}>
              Read the format spec
            </Link>
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-3">
          {[
            { label: "Published traces", value: formatInt(stats.publishedTraces) },
            { label: "Contributors", value: formatInt(stats.contributors) },
            { label: "Tokens of agent work", value: formatTokens(stats.totalTokens) },
            { label: "Tool calls", value: formatTokens(stats.toolCalls) },
          ].map((s) => (
            <div key={s.label} className="rounded-xl border border-border bg-bg-subtle p-5">
              <dt className="text-sm text-fg-muted">{s.label}</dt>
              <dd className="mt-1 text-3xl font-semibold tracking-tight tabular-nums">{s.value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="how" className="flex flex-col gap-6">
        <h2 id="how" className="text-2xl font-semibold tracking-tight">
          How it works
        </h2>
        <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((s, i) => (
            <li key={s.title} className="rounded-xl border border-border p-5">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-accent-subtle font-mono text-sm font-semibold text-accent-text">
                {i + 1}
              </span>
              <h3 className="mt-3 font-semibold">{s.title}</h3>
              <p className="mt-1.5 text-sm text-fg-muted">{s.body}</p>
            </li>
          ))}
        </ol>
        <p className="text-sm text-fg-subtle">
          Redaction is thorough but automated: review every draft. traces.host is provided as is —{" "}
          <Link href="/disclaimer" className="underline">
            use at your own risk
          </Link>
          .
        </p>
      </section>

      <section aria-labelledby="top" className="flex flex-col gap-5">
        <div className="flex items-end justify-between gap-4">
          <h2 id="top" className="text-2xl font-semibold tracking-tight">
            Top traces this week
          </h2>
          <Link href="/explore?sort=top" className="text-sm text-accent-text hover:underline">
            See all →
          </Link>
        </div>
        {topItems.length ? (
          <div className="grid gap-3 md:grid-cols-2">
            {topItems.map((t) => (
              <TraceCardView key={t.id} trace={t} />
            ))}
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-border-strong p-10 text-center text-fg-muted">
            No traces published this week yet.{" "}
            <Link href="/docs/cli" className="text-accent-text underline">
              Be the first
            </Link>
            .
          </div>
        )}
      </section>
    </div>
  );
}
