import type { PublicUser, TraceCard as TraceCardData } from "@traces-host/api-contract";
import { AGENT_LABELS, type AgentId } from "@traces-host/format";
import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { TriangleUpIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { formatRelative, formatTokens, pluralize, repTier } from "@/lib/format";
import { RichText } from "./redaction-chip";

/** ts_headline StartSel / StopSel from core-server (private-use characters). */
const SNIPPET_START = "\uE000";
const SNIPPET_END = "\uE001";

/** One stable hue per agent (mid-saturation so it reads on light and dark backgrounds). */
const AGENT_COLORS: Record<string, string> = {
  "claude-code": "#e0794f",
  codex: "#14b88a",
  pi: "#8b5cf6",
  opencode: "#3b82f6",
  "gemini-cli": "#06b6d4",
  "traces-code": "#d4a017",
};

function agentLabel(agent: string): string {
  return AGENT_LABELS[agent as AgentId] ?? agent;
}

/** Agent name with its color dot. */
export function AgentBadge({ agent, className }: { agent: string; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", className)}>
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full"
        style={{ backgroundColor: AGENT_COLORS[agent] ?? "var(--fg-subtle)" }}
      />
      {agentLabel(agent)}
    </span>
  );
}

export function Avatar({
  user,
  size = 20,
}: {
  user: Pick<PublicUser, "avatarUrl" | "username">;
  size?: number;
}) {
  if (!user.avatarUrl)
    return (
      <span
        aria-hidden="true"
        className="inline-flex shrink-0 items-center justify-center rounded-full bg-bg-inset font-semibold text-fg-muted uppercase"
        style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.4)) }}
      >
        {user.username.slice(0, 2)}
      </span>
    );
  return (
    // biome-ignore lint/performance/noImgElement: tiny avatars from Clerk/GitHub; next/image adds no value
    <img
      src={user.avatarUrl}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className="shrink-0 rounded-full bg-bg-inset"
    />
  );
}

const TIER_LABEL = {
  new: "New",
  member: "Member",
  trusted: "Trusted",
  veteran: "Veteran",
} as const;

/** Reputation number, colored by tier. */
export function RepBadge({ reputation }: { reputation: number }) {
  const tier = repTier(reputation);
  return (
    <span
      title={`Reputation ${reputation} · ${TIER_LABEL[tier]}`}
      className={cn(
        "inline-flex h-[18px] items-center rounded px-1 font-mono text-[11px] tabular-nums",
        tier === "veteran" && "bg-accent-subtle text-accent-text",
        tier === "trusted" && "bg-success-subtle text-success-text",
        tier === "member" && "bg-bg-muted text-fg-muted",
        tier === "new" && "bg-bg-muted text-fg-subtle",
      )}
    >
      {reputation}
    </span>
  );
}

export function AuthorLink({
  user,
  showRep = false,
  size = 18,
}: {
  user: PublicUser;
  showRep?: boolean;
  size?: number;
}) {
  return (
    <Link
      href={`/u/${encodeURIComponent(user.username)}`}
      className="inline-flex min-w-0 items-center gap-1.5 text-fg-muted transition-colors hover:text-fg"
    >
      <Avatar user={user} size={size} />
      <span className="truncate">{user.username}</span>
      {showRep ? <RepBadge reputation={user.reputation} /> : null}
    </Link>
  );
}

/** Search snippet with ts_headline marks (private-use chars from core-server) → <mark>. */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(SNIPPET_START);
  return (
    <p className="line-clamp-2 text-sm text-fg-muted">
      {parts.map((part, i) => {
        // biome-ignore lint/suspicious/noArrayIndexKey: positional segments of an immutable string
        if (i === 0) return <RichText key={i} text={part} />;
        const [hit, rest = ""] = part.split(SNIPPET_END);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: positional segments of an immutable string
          <Fragment key={i}>
            <mark className="rounded-[3px] bg-accent-subtle px-0.5 text-fg">{hit}</mark>
            <RichText text={rest} />
          </Fragment>
        );
      })}
    </p>
  );
}

const STATUS: Record<string, { tone: BadgeTone; label: string }> = {
  draft: { tone: "neutral", label: "Draft" },
  processing: { tone: "info", label: "Processing" },
  uploading: { tone: "info", label: "Uploading" },
  quarantined: { tone: "warn", label: "Quarantined" },
  failed: { tone: "danger", label: "Failed" },
  removed: { tone: "danger", label: "Removed" },
  published: { tone: "success", label: "Published" },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { tone: "neutral" as const, label: status };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

/** Items separated by a middle dot; falsy items are skipped. */
export function MetaLine({ items, className }: { items: ReactNode[]; className?: string }) {
  const shown = items.filter((x) => x !== null && x !== undefined && x !== false && x !== "");
  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg-subtle",
        className,
      )}
    >
      {shown.map((item, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static positional list
        <Fragment key={i}>
          {i > 0 ? (
            <span aria-hidden="true" className="text-border-strong">
              ·
            </span>
          ) : null}
          {item}
        </Fragment>
      ))}
    </div>
  );
}

/**
 * One trace in a list. Render inside <TraceList> (which draws the border and dividers).
 * `actions` sits on the right (vote / collect); without actions, published traces show their
 * score there instead.
 */
export function TraceCardView({
  trace,
  actions,
  showStatus = false,
  href,
  note,
}: {
  trace: TraceCardData;
  actions?: ReactNode;
  showStatus?: boolean;
  href?: string;
  note?: string | null;
}) {
  const link = href ?? (trace.status === "published" ? `/t/${trace.id}` : `/drafts/${trace.id}`);
  const score = trace.upvotes - trace.downvotes;
  return (
    <article className="group relative flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-bg-subtle has-[h3_a:focus-visible]:bg-bg-subtle has-[h3_a:focus-visible]:outline-2 has-[h3_a:focus-visible]:-outline-offset-2 has-[h3_a:focus-visible]:outline-ring sm:flex-row sm:items-start sm:gap-6">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-start gap-2">
          <h3 className="min-w-0 flex-1 text-[15px] leading-snug font-medium text-fg">
            <Link href={link} className="after:absolute after:inset-0 focus-visible:outline-none">
              {trace.title || "Untitled trace"}
            </Link>
          </h3>
          {showStatus ? <StatusBadge status={trace.status} /> : null}
        </div>
        {trace.snippet ? <Snippet text={trace.snippet} /> : null}
        {note ? (
          <p className="border-l-2 border-border-strong pl-2.5 text-sm text-fg-muted">{note}</p>
        ) : null}
        <MetaLine
          className="mt-1"
          items={[
            <span key="a" className="relative z-10 min-w-0">
              <AuthorLink user={trace.author} />
            </span>,
            <AgentBadge key="g" agent={trace.agent} />,
            trace.primaryModel ? (
              <span key="m" className="max-w-[16rem] truncate font-mono text-xs">
                {trace.primaryModel}
              </span>
            ) : null,
            <span key="t" className="tabular-nums" title="Total tokens">
              {formatTokens(trace.totalTokens)} tokens
            </span>,
            <span key="c" className="tabular-nums">
              {pluralize(trace.toolCallCount, "tool call")}
            </span>,
            <time key="d" dateTime={trace.publishedAt ?? trace.createdAt}>
              {formatRelative(trace.publishedAt ?? trace.createdAt)}
            </time>,
          ]}
        />
      </div>
      {actions ? (
        <div className="relative z-10 flex shrink-0 items-center gap-1.5 has-[[aria-expanded=true]]:z-30">
          {actions}
        </div>
      ) : trace.status === "published" ? (
        <span
          className="hidden shrink-0 items-center gap-1 pt-0.5 text-[13px] text-fg-subtle tabular-nums sm:inline-flex"
          title={`${trace.upvotes} up · ${trace.downvotes} down`}
        >
          <TriangleUpIcon className="h-3.5 w-3.5" />
          {score}
        </span>
      ) : null}
    </article>
  );
}

/** Bordered list with dividers for TraceCardView rows. */
export function TraceList({
  children,
  ordered = false,
  className,
}: {
  children: ReactNode;
  ordered?: boolean;
  className?: string;
}) {
  const cls = cn(
    "divide-y divide-border rounded-lg border border-border bg-bg [&>li:first-child_article]:rounded-t-lg [&>li:last-child_article]:rounded-b-lg",
    className,
  );
  return ordered ? <ol className={cls}>{children}</ol> : <ul className={cls}>{children}</ul>;
}
