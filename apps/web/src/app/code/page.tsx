import { type CreditEarnTerms, type CreditRates, creditEarningOn } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { CopyCommand } from "@/components/copy-command";
import { buttonClasses } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { ArrowRightIcon, ExternalIcon, GitHubIcon } from "@/components/ui/icons";
import { SectionHeader } from "@/components/ui/page-header";
import { formatExactMicros, formatInt } from "@/lib/format";
import { getServices } from "@/server/context";
import { reportError } from "@/server/error-sink";

export const metadata: Metadata = {
  title: "Traces Code",
  description:
    "Traces Code is a terminal coding agent with free model access through traces.host. Sign in with your traces.host account and start coding; there is no API key to bring.",
};

const INSTALL = "npm install -g @traces-host/code";
const SOURCE_URL = "https://github.com/traces-host/traces.host/tree/main/apps/agent";
const NPM_URL = "https://www.npmjs.com/package/@traces-host/code";

const link = "text-fg-muted underline decoration-border-strong hover:text-fg";

function Code({ children }: { children: ReactNode }) {
  return <code className="font-mono text-[13px] text-fg">{children}</code>;
}

const STEPS: { title: string; body: ReactNode }[] = [
  {
    title: "Run it in a project",
    body: (
      <>
        Open a terminal in your project directory and run <Code>traces-code</Code>.
      </>
    ),
  },
  {
    title: "Sign in with traces.host",
    body: "Choose Sign in with traces.host and approve the code in your browser. There is no API key to bring.",
  },
  {
    title: "Ask for what you want done",
    body: (
      <>
        Traces Code reads your code, runs commands and edits files. Type <Code>/traces</Code> any
        time to see your account, usage windows and credit.
      </>
    ),
  },
];

const FEATURES: { title: string; body: ReactNode }[] = [
  {
    title: "Free inference",
    body: (
      <>
        Models run through traces.host at no cost to you. Each account has a 5-hour and a weekly
        usage window that keep it fair; see yours on the{" "}
        <Link href="/settings/usage" className={link}>
          usage page
        </Link>
        .
      </>
    ),
  },
  {
    title: "Earn credit by sharing",
    body: (
      <>
        Publishing a Traces Code session on traces.host earns credit at the{" "}
        <a href="#earn" className={link}>
          rates below
        </a>
        , spent before your usage windows. Credit expires, and unpublishing or deleting a credited
        session takes some of it back. Your balance and history are on the{" "}
        <Link href="/settings/usage" className={link}>
          usage page
        </Link>
        .
      </>
    ),
  },
  {
    title: "Your sessions stay local",
    body: (
      <>
        Traces Code never uploads anything by itself. Sessions stay on your computer until you run{" "}
        <Code>/traces upload</Code>, which hands the session to your installed{" "}
        <Link href="/docs/cli" className={link}>
          traces CLI
        </Link>
        . It redacts it on your machine and saves it as a private draft for you to review.
      </>
    ),
  },
  {
    title: "Built on OpenCode",
    body: (
      <>
        Traces Code is a fork of{" "}
        <a href="https://github.com/anomalyco/opencode" className={link}>
          OpenCode
        </a>{" "}
        with traces.host as its only provider. It keeps its data apart from any OpenCode install and
        still reads <Code>opencode.json</Code> and <Code>.opencode/</Code> in your projects, minus
        their provider and model settings.
      </>
    ),
  },
];

type Row<K> = { key: K; label: string; detail: string };

const RATE_ROWS: Row<keyof CreditRates>[] = [
  { key: "inputMicrosPerMtok", label: "Input", detail: "Uncached input tokens" },
  { key: "outputMicrosPerMtok", label: "Output", detail: "Output tokens, reasoning included" },
];

const CAP_ROWS: Row<"maxPerTraceMicros" | "maxPerWeekMicros" | "maxBalanceMicros">[] = [
  {
    key: "maxPerTraceMicros",
    label: "Per session",
    detail: "The most one published session can earn in total",
  },
  { key: "maxPerWeekMicros", label: "Per week", detail: "The most you can earn in any 7 days" },
  {
    key: "maxBalanceMicros",
    label: "Balance",
    detail: "New credit stops being added once your balance reaches this",
  },
];

/** The admin-set earn terms; null when they can't be read (the rest of the page still renders). */
async function loadEarnTerms(): Promise<CreditEarnTerms | null> {
  try {
    return await (await getServices()).credit.earnTerms();
  } catch (err) {
    reportError(err, { label: "[code] earn terms lookup failed" });
    return null;
  }
}

/** A three-column table: row label, what it means, and a right-aligned amount. */
function TermsTable({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: [string, string, string];
  rows: { key: string; label: string; detail: string; value: ReactNode }[];
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-bg-subtle text-left text-xs text-fg-muted">
          <tr>
            <th scope="col" className="w-32 px-3 py-2 font-medium">
              {columns[0]}
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              {columns[1]}
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              {columns[2]}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((r) => (
            <tr key={r.key}>
              <th scope="row" className="px-3 py-2 text-left font-medium">
                {r.label}
              </th>
              <td className="px-3 py-2 text-fg-muted">{r.detail}</td>
              <td className="px-3 py-2 text-right whitespace-nowrap tabular-nums">{r.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const subtle = (text: string) => <span className="text-fg-subtle">{text}</span>;

function EarnTerms({ terms }: { terms: CreditEarnTerms | null }) {
  if (!terms) {
    return (
      <p className="text-sm text-fg-muted">
        The current rates can't be shown right now. Please try again later.
      </p>
    );
  }
  if (!creditEarningOn(terms)) {
    return (
      <Callout tone="neutral" title="Earning credit is turned off right now">
        <p>Publishing a Traces Code session doesn't earn credit at the moment.</p>
      </Callout>
    );
  }
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-3">
        <h3 className="font-medium">Rates</h3>
        <TermsTable
          caption="Credit earned per 1M tokens"
          columns={["Tokens", "What counts", "You earn per 1M tokens"]}
          rows={RATE_ROWS.map((r) => {
            const micros = terms[r.key];
            return {
              ...r,
              value: micros && micros > 0 ? formatExactMicros(micros) : subtle("Nothing"),
            };
          })}
        />
        <p className="text-xs leading-5 text-fg-subtle">
          A published session earns the input and output amounts added together. Only tokens
          traces.host served for that session count.
        </p>
      </div>
      <div className="flex flex-col gap-3">
        <h3 className="font-medium">Limits</h3>
        <TermsTable
          caption="Limits on earned credit"
          columns={["Limit", "What it means", "Amount"]}
          rows={CAP_ROWS.map((r) => {
            const micros = terms[r.key];
            return {
              ...r,
              value: micros === null ? subtle("No limit") : formatExactMicros(micros),
            };
          })}
        />
      </div>
      {terms.newAccount ? <NewAccountEarning {...terms.newAccount} /> : null}
    </div>
  );
}

/** Shown only while new accounts earn less than everyone else (BETA_READINESS_PLAN.md G3). */
function NewAccountEarning({
  minGithubAgeDays,
  earnPercent,
}: {
  minGithubAgeDays: number;
  earnPercent: number;
}) {
  const age =
    minGithubAgeDays === 0
      ? "If traces.host doesn't know your GitHub account's age yet"
      : `If your GitHub account is less than ${formatInt(minGithubAgeDays)} ${minGithubAgeDays === 1 ? "day" : "days"} old, or traces.host doesn't know its age yet`;
  return (
    <Callout tone="neutral" title="New accounts earn less">
      <p>
        {age},{" "}
        {earnPercent === 0
          ? "publishing doesn't earn credit."
          : `a published session earns ${earnPercent}% of the amount above.`}{" "}
        Sessions still publish as usual.
      </p>
    </Callout>
  );
}

export default async function TracesCodePage() {
  const terms = await loadEarnTerms();
  return (
    <div className="flex flex-col gap-20 sm:gap-24">
      <section className="flex flex-col gap-6">
        <h1 className="max-w-2xl text-4xl leading-[1.08] font-semibold tracking-[-0.025em] sm:text-5xl">
          Traces Code
        </h1>
        <p className="max-w-xl text-lg leading-relaxed text-pretty text-fg-muted">
          A terminal coding agent with free model access through traces.host. Sign in with your
          traces.host account and start coding.
        </p>
        <div className="flex flex-col gap-3 pt-2 sm:flex-row sm:items-center">
          <CopyCommand command={INSTALL} className="sm:w-96" />
          <a href={NPM_URL} className={buttonClasses({ variant: "outline", size: "lg" })}>
            View on npm
            <ExternalIcon />
          </a>
        </div>
        <p className="max-w-2xl text-sm leading-6 text-fg-subtle">
          Or <Code>pnpm add -g @traces-host/code</Code> or <Code>bun add -g @traces-host/code</Code>
          . Prebuilt for macOS, Linux (glibc and musl) and Windows on arm64 and x64; needs Node.js
          18 or newer. The binary comes in as an optional dependency, so keep those enabled. No
          install scripts run.
        </p>
      </section>

      <section aria-labelledby="start" className="flex flex-col gap-8">
        <SectionHeader
          id="start"
          title={<span className="text-xl tracking-tight">Getting started</span>}
        />
        <ol className="grid gap-x-8 gap-y-8 sm:grid-cols-3">
          {STEPS.map((s, i) => (
            <li key={s.title} className="flex flex-col gap-2 border-t border-border pt-4">
              <span className="font-mono text-xs text-fg-subtle tabular-nums">
                {String(i + 1).padStart(2, "0")}
              </span>
              <h3 className="font-medium">{s.title}</h3>
              <p className="text-sm leading-relaxed text-fg-muted">{s.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="why" className="flex flex-col gap-8">
        <SectionHeader
          id="why"
          title={<span className="text-xl tracking-tight">How it works with traces.host</span>}
        />
        <ul className="grid gap-x-8 gap-y-8 sm:grid-cols-2">
          {FEATURES.map((f) => (
            <li key={f.title} className="flex flex-col gap-2 border-t border-border pt-4">
              <h3 className="font-medium">{f.title}</h3>
              <p className="text-sm leading-relaxed text-fg-muted">{f.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="share" className="grid gap-10 lg:grid-cols-2">
        <div className="flex flex-col gap-4">
          <SectionHeader
            id="share"
            title={<span className="text-xl tracking-tight">Share a session</span>}
            description={
              <>
                Run <Code>/traces upload</Code> or <Code>/traces publish</Code> in Traces Code, with
                the traces CLI installed. Or upload from a terminal: <Code>/traces</Code> prints the
                command for the current session.
              </>
            }
          />
          <CopyCommand command="npx @traces-host/cli upload <session id>" />
          <Link
            href="/explore?agent=traces-code"
            className="inline-flex items-center gap-1 text-sm text-fg-muted hover:text-fg"
          >
            Browse published Traces Code sessions <ArrowRightIcon className="h-3.5 w-3.5" />
          </Link>
        </div>
        <div className="flex flex-col gap-4">
          <SectionHeader
            id="update"
            title={<span className="text-xl tracking-tight">Update</span>}
            description="Traces Code doesn't update itself yet. traces.host stops serving versions that are too old, and Traces Code tells you when that happens."
          />
          <CopyCommand command="npm install -g @traces-host/code@latest" />
        </div>
      </section>

      <section aria-labelledby="earn" className="flex flex-col gap-6">
        <SectionHeader
          id="earn"
          title={<span className="text-xl tracking-tight">What you earn</span>}
          description="Credit for publishing a Traces Code session, at the rates and limits traces.host currently sets. Both can change."
        />
        <EarnTerms terms={terms} />
      </section>

      <section className="flex flex-col gap-4 border-t border-border pt-8 text-sm leading-6 text-fg-subtle">
        <p className="max-w-3xl">
          Using Traces Code and traces.host means accepting the{" "}
          <Link href="/terms" className={link}>
            Terms
          </Link>
          . See the{" "}
          <Link href="/privacy" className={link}>
            Privacy notice
          </Link>{" "}
          and the{" "}
          <Link href="/disclaimer" className={link}>
            Disclaimer
          </Link>
          : Traces Code runs commands and edits files on your computer, and model output can be
          wrong.
        </p>
        <a
          href={SOURCE_URL}
          className="inline-flex items-center gap-1.5 self-start text-fg-muted hover:text-fg"
        >
          <GitHubIcon />
          Source on GitHub (MIT)
        </a>
      </section>
    </div>
  );
}
