import type { CollectionDetail } from "@traces-host/api-contract";
import { AGENT_LABELS, type AgentId } from "@traces-host/format";
import Link from "next/link";
import type { ReactNode } from "react";
import { CopyCommand } from "@/components/copy-command";
import { AuthorLink } from "@/components/trace/trace-card";
import { formatDate, formatInt, formatTokens } from "@/lib/format";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-border pt-4 first:border-t-0 first:pt-0">
      <h2 className="text-xs font-semibold tracking-wide text-fg-subtle uppercase">{title}</h2>
      {children}
    </section>
  );
}

function Breakdown({
  rows,
  label = (s) => s,
  href,
}: {
  rows: { name: string; count: number }[];
  label?: (name: string) => string;
  href?: (name: string) => string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <ul className="flex flex-col gap-1.5">
      {rows.slice(0, 6).map((r) => (
        <li key={r.name} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-3 text-[13px]">
            {href ? (
              <Link
                href={href(r.name)}
                className="truncate text-fg-muted hover:text-fg hover:underline"
              >
                {label(r.name)}
              </Link>
            ) : (
              <span className="truncate text-fg-muted">{label(r.name)}</span>
            )}
            <span className="shrink-0 text-fg-subtle tabular-nums">{formatInt(r.count)}</span>
          </div>
          <span className="h-1 rounded-full bg-bg-muted">
            <span
              className="block h-1 rounded-full bg-fg-subtle"
              style={{ width: `${Math.max(4, (r.count / max) * 100)}%` }}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Repo-style sidebar: dataset stats, breakdowns, people and the "use it" commands. */
export function CollectionSidebar({ detail }: { detail: CollectionDetail }) {
  const s = detail.stats;
  const ref = `${detail.owner.username}/${detail.name}`;
  return (
    <aside aria-label="About this collection" className="flex flex-col gap-4">
      <Section title="Dataset">
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-[13px]">
          <dt className="text-fg-subtle">Published traces</dt>
          <dd className="text-right tabular-nums">{formatInt(s?.publishedCount ?? 0)}</dd>
          <dt className="text-fg-subtle">Total tokens</dt>
          <dd className="text-right tabular-nums">{formatTokens(s?.totalTokens ?? 0)}</dd>
          <dt className="text-fg-subtle">Downloads</dt>
          <dd className="text-right tabular-nums">{formatInt(detail.downloadCount)}</dd>
          <dt className="text-fg-subtle">Likes</dt>
          <dd className="text-right tabular-nums">{formatInt(detail.likeCount)}</dd>
          {s?.lastPublishedAt ? (
            <>
              <dt className="text-fg-subtle">Latest trace</dt>
              <dd className="text-right">{formatDate(s.lastPublishedAt)}</dd>
            </>
          ) : null}
          {detail.createdAt ? (
            <>
              <dt className="text-fg-subtle">Created</dt>
              <dd className="text-right">{formatDate(detail.createdAt)}</dd>
            </>
          ) : null}
          <dt className="text-fg-subtle">License</dt>
          <dd className="text-right">CC0-1.0</dd>
        </dl>
      </Section>
      {s?.agents.length ? (
        <Section title="Agents">
          <Breakdown
            rows={s.agents}
            label={(a) => AGENT_LABELS[a as AgentId] ?? a}
            href={(a) => `/explore?agent=${encodeURIComponent(a)}`}
          />
        </Section>
      ) : null}
      {s?.models.length ? (
        <Section title="Models">
          <Breakdown rows={s.models} />
        </Section>
      ) : null}
      {s?.languages.length ? (
        <Section title="Languages">
          <Breakdown rows={s.languages} />
        </Section>
      ) : null}
      <Section title="People">
        <ul className="flex flex-col gap-1.5 text-[13px]">
          <li className="flex items-center justify-between gap-2">
            <AuthorLink user={detail.owner} showRep />
            <span className="text-xs text-fg-subtle">owner</span>
          </li>
          {detail.contributors.map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-2">
              <AuthorLink user={u} showRep />
              <span className="text-xs text-fg-subtle">contributor</span>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Use this dataset">
        <p className="text-[13px] text-fg-muted">
          Download an export (zip of JSONL shards with a dataset card) from the CLI:
        </p>
        <CopyCommand command={`npx @traces-host/cli@latest pull ${ref}`} className="text-xs" />
      </Section>
    </aside>
  );
}
