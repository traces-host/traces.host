import type { PublicUser, TraceCard as TraceCardData } from "@traces-host/api-contract";
import { AGENT_LABELS, type AgentId } from "@traces-host/format";
import Link from "next/link";
import { Fragment } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/cn";
import { formatQuality, formatRelative, formatTokens, repTier } from "@/lib/format";
import { RichText } from "./redaction-chip";

const SNIPPET_START = "";
const SNIPPET_END = "";

export function AgentBadge({ agent }: { agent: string }) {
  return (
    <Badge tone="accent" className="font-semibold">
      {AGENT_LABELS[agent as AgentId] ?? agent}
    </Badge>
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
        className="inline-flex shrink-0 items-center justify-center rounded-full bg-bg-inset text-[10px] font-semibold text-fg-muted uppercase"
        style={{ width: size, height: size }}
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

export function RepBadge({ reputation }: { reputation: number }) {
  const tier = repTier(reputation);
  return (
    <span
      title={`Reputation ${reputation} (${tier})`}
      className={cn(
        "rounded px-1 font-mono text-[11px] leading-4 tabular-nums",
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

export function AuthorLink({ user }: { user: PublicUser }) {
  return (
    <Link
      href={`/u/${encodeURIComponent(user.username)}`}
      className="inline-flex min-w-0 items-center gap-1.5 text-sm text-fg-muted hover:text-fg"
    >
      <Avatar user={user} />
      <span className="truncate">{user.username}</span>
      <RepBadge reputation={user.reputation} />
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
            <mark className="rounded-sm bg-accent-subtle px-0.5 text-fg">{hit}</mark>
            <RichText text={rest} />
          </Fragment>
        );
      })}
    </p>
  );
}

const STATUS_TONES: Record<string, "neutral" | "warn" | "danger" | "info" | "success"> = {
  draft: "info",
  processing: "warn",
  uploading: "warn",
  quarantined: "danger",
  failed: "danger",
  removed: "danger",
  published: "success",
};

export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONES[status] ?? "neutral"}>{status}</Badge>;
}

/** Search/list result card. `actions` renders on the right (vote/collect buttons). */
export function TraceCardView({
  trace,
  actions,
  showStatus = false,
  href,
  note,
}: {
  trace: TraceCardData;
  actions?: React.ReactNode;
  showStatus?: boolean;
  href?: string;
  note?: string | null;
}) {
  const link = href ?? (trace.status === "published" ? `/t/${trace.id}` : `/drafts/${trace.id}`);
  const chips = [...trace.languages.slice(0, 3), ...trace.tags.slice(0, 3)];
  return (
    <article className="group relative flex flex-col gap-2 rounded-xl border border-border bg-bg p-4 transition-colors hover:border-border-strong">
      <div className="flex flex-wrap items-center gap-2">
        <AgentBadge agent={trace.agent} />
        {trace.primaryModel ? (
          <span className="truncate font-mono text-xs text-fg-subtle">{trace.primaryModel}</span>
        ) : null}
        {showStatus ? <StatusBadge status={trace.status} /> : null}
        <span className="ml-auto text-xs text-fg-subtle">
          {formatRelative(trace.publishedAt ?? trace.createdAt)}
        </span>
      </div>
      <h3 className="text-[15px] leading-snug font-semibold">
        <Link
          href={link}
          className="after:absolute after:inset-0 after:rounded-xl hover:underline focus-visible:outline-none"
        >
          {trace.title || "Untitled trace"}
        </Link>
      </h3>
      {trace.snippet ? <Snippet text={trace.snippet} /> : null}
      {note ? <p className="text-sm text-fg-muted italic">“{note}”</p> : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-fg-subtle">
        <span className="relative z-10">
          <AuthorLink user={trace.author} />
        </span>
        <span title="Total tokens">{formatTokens(trace.totalTokens)} tokens</span>
        <span>{trace.messageCount} msgs</span>
        <span>{trace.toolCallCount} tool calls</span>
        {trace.status === "published" ? (
          <span title="Quality (Bayesian, from weighted votes)">
            ▲{trace.upvotes} ▼{trace.downvotes} · q {formatQuality(trace.quality)}
          </span>
        ) : null}
        {chips.length ? (
          <span className="flex flex-wrap gap-1">
            {chips.map((c) => (
              <Badge key={c} tone="outline">
                {c}
              </Badge>
            ))}
          </span>
        ) : null}
        {actions ? (
          <span className="relative z-10 ml-auto flex items-center gap-1.5">{actions}</span>
        ) : null}
      </div>
    </article>
  );
}
