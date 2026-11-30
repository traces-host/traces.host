"use client";

import {
  AGENT_LABELS,
  type AssistantMessage,
  type EventMessage,
  type Subagent,
  type ToolMessage,
  type UserMessage,
} from "@traces-host/format";
import { memo, type ReactNode, useContext, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { formatTokens } from "@/lib/format";
import { hasPlaceholderOf } from "@/lib/placeholders";
import { containsPlaceholder, rowHasPlaceholder } from "@/lib/redaction-index";
import { buildRows, type TraceRow } from "@/lib/trace-rows";
import { Markdown } from "./markdown";
import { RichText } from "./redaction-chip";
import { useReveal } from "./reveal";
import { Chevron, clip, Offset, OmittedImage, ViewerPrefsContext } from "./shared";
import { ToolCallView, ToolOutput } from "./tools/tool-call";

export { type ToolsMode, type ViewerPrefs, ViewerPrefsContext } from "./shared";

function RoleLabel({
  children,
  tone,
}: {
  children: ReactNode;
  tone: "user" | "assistant" | "tool" | "event";
}) {
  return (
    <span
      className={cn(
        "text-[13px] font-medium",
        tone === "user" && "text-fg",
        tone === "assistant" && "text-fg",
        tone === "tool" && "text-fg-muted",
        tone === "event" && "text-fg-subtle",
      )}
    >
      {children}
    </span>
  );
}

export const UserMessageView = memo(function UserMessageView({
  message,
  turn,
}: {
  message: UserMessage;
  turn: number;
}) {
  return (
    <div className="rounded-lg border border-border bg-bg-subtle px-4 py-3">
      <div className="mb-1 flex items-center gap-2">
        <RoleLabel tone="user">User</RoleLabel>
        <a
          href={`#turn-${turn}`}
          className="text-xs text-fg-subtle tabular-nums hover:text-fg"
          aria-label={`Link to turn ${turn}`}
        >
          Turn {turn}
        </a>
        <span className="ml-auto">
          <Offset t={message.t} />
        </span>
      </div>
      {message.content.map((p, i) =>
        p.type === "text" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: content parts are positional
          <Markdown key={i} text={clip(p.text).text} />
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: content parts are positional
          <OmittedImage key={i} mime={p.mime} />
        ),
      )}
    </div>
  );
});

function ReasoningBlock({ text, form }: { text: string; form: "raw" | "summary" }) {
  const prefs = useContext(ViewerPrefsContext);
  const preview = text.replace(/\s+/g, " ").slice(0, 160);
  const ref = useRef<HTMLDetailsElement>(null);
  useReveal((category) => {
    if (ref.current && hasPlaceholderOf(text, category)) ref.current.open = true;
  });
  return (
    <details
      key={prefs.version}
      ref={ref}
      open={prefs.expandReasoning}
      className="details-reset group my-2"
    >
      <summary
        className="-mx-1.5 flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-[13px] text-fg-subtle select-none hover:bg-bg-muted hover:text-fg-muted"
        title={
          form === "raw"
            ? "Raw provider chain-of-thought"
            : "Summarized thinking (not the raw chain-of-thought)"
        }
      >
        <Chevron />
        <span className="shrink-0 font-medium">
          {form === "raw" ? "Reasoning" : "Reasoning summary"}
        </span>
        <span className="min-w-0 flex-1 truncate italic group-open:hidden">{preview}</span>
      </summary>
      <div className="mt-1 ml-[7px] border-l-2 border-border pl-4 text-fg-muted">
        <Markdown text={clip(text).text} />
      </div>
    </details>
  );
}

export const AssistantMessageView = memo(function AssistantMessageView({
  message,
  results,
  subagents,
  continued = false,
}: {
  message: AssistantMessage;
  results: Record<string, ToolMessage>;
  subagents: Record<string, Subagent[]>;
  /** Follows another assistant message in the same turn: the header would only repeat. */
  continued?: boolean;
}) {
  const u = message.usage;
  const tokens =
    u && (u.input_tokens !== null || u.output_tokens !== null)
      ? `${formatTokens(u.input_tokens)} in · ${formatTokens(u.output_tokens)} out`
      : null;
  return (
    <div className="px-1">
      <div
        className={cn("mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5", continued && "sr-only")}
      >
        <RoleLabel tone="assistant">Assistant</RoleLabel>
        {message.model ? (
          <span className="font-mono text-[11px] text-fg-subtle">{message.model}</span>
        ) : null}
        <span className="ml-auto flex items-center gap-3">
          {tokens ? (
            <span
              className="font-mono text-[11px] text-fg-subtle tabular-nums"
              title="input / output tokens for this message"
            >
              {tokens}
            </span>
          ) : null}
          <Offset t={message.t} />
        </span>
      </div>
      {message.content.map((p, i) => {
        switch (p.type) {
          case "text":
            // biome-ignore lint/suspicious/noArrayIndexKey: content parts are positional
            return <Markdown key={i} text={clip(p.text).text} />;
          case "reasoning":
            // biome-ignore lint/suspicious/noArrayIndexKey: content parts are positional
            return <ReasoningBlock key={i} text={p.text} form={p.form} />;
          case "tool_call":
            return (
              <ToolCallView key={p.id} call={p} result={results[p.id]} startedAt={message.t}>
                {subagents[p.id]?.map((s) => (
                  <SubagentView key={s.id} subagent={s} />
                ))}
              </ToolCallView>
            );
          case "image":
            // biome-ignore lint/suspicious/noArrayIndexKey: content parts are positional
            return <OmittedImage key={i} mime={p.mime} />;
          default:
            return null;
        }
      })}
    </div>
  );
});

export function OrphanToolView({ message }: { message: ToolMessage }) {
  return (
    <div className="rounded-md border border-border p-3">
      <div className="mb-1.5 flex items-center gap-2">
        <RoleLabel tone="tool">Tool</RoleLabel>
        <span className="font-mono text-xs text-fg">{message.name}</span>
      </div>
      <ToolOutput result={message} />
    </div>
  );
}

const EVENT_LABELS: Record<EventMessage["event"], string> = {
  compaction: "Context compacted",
  model_change: "Model changed",
  interrupted: "Interrupted",
  mode_change: "Mode changed",
  error: "Error",
  info: "Info",
};

export function EventView({ message }: { message: EventMessage }) {
  const text = message.content.map((p) => p.text).join("\n");
  const long = message.event === "compaction" && text.length > 0;
  const ref = useRef<HTMLDetailsElement>(null);
  useReveal((category) => {
    if (ref.current && hasPlaceholderOf(text, category)) ref.current.open = true;
  });
  return (
    <div className="flex items-start gap-3 py-1">
      <div className="mt-2.5 h-px min-w-6 flex-1 bg-border" aria-hidden="true" />
      <div
        className={cn(
          "max-w-[85%] text-center text-xs",
          message.event === "error" ? "text-danger-text" : "text-fg-subtle",
        )}
      >
        <span className="font-medium">{EVENT_LABELS[message.event]}</span>
        {long ? (
          <details ref={ref} className="mt-1 text-left">
            <summary className="cursor-pointer text-center hover:text-fg">Show summary</summary>
            <div className="mt-2 rounded-md border border-border bg-bg-subtle p-3 text-fg-muted">
              <Markdown text={clip(text).text} />
            </div>
          </details>
        ) : text ? (
          <span>
            {" — "}
            <RichText text={text.slice(0, 500)} />
          </span>
        ) : null}
      </div>
      <div className="mt-2.5 h-px min-w-6 flex-1 bg-border" aria-hidden="true" />
    </div>
  );
}

/** A subagent run, nested under the tool call that spawned it (progressively rendered). */
export function SubagentView({ subagent, depth = 1 }: { subagent: Subagent; depth?: number }) {
  const { rows } = useMemo(
    () => buildRows(subagent.messages, subagent.subagents, `s${subagent.id}-`),
    [subagent],
  );
  const [limit, setLimit] = useState(40);
  const ref = useRef<HTMLDetailsElement>(null);
  useReveal((category) => {
    if (!ref.current || !containsPlaceholder(subagent, category)) return;
    ref.current.open = true;
    let last = -1;
    rows.forEach((r, i) => {
      if (rowHasPlaceholder(r, category)) last = i;
    });
    if (last >= 0) setLimit((l) => Math.max(l, last + 1));
  });
  const u = subagent.usage;
  return (
    <details
      ref={ref}
      className="details-reset group mt-1.5 ml-3 rounded-md border border-border bg-bg-subtle sm:ml-5"
    >
      <summary className="flex cursor-pointer flex-wrap items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] select-none hover:bg-bg-muted group-open:rounded-b-none">
        <Chevron />
        <span className="font-medium">Subagent</span>
        {subagent.agent_type ? (
          <span className="font-mono text-xs text-fg-muted">{subagent.agent_type}</span>
        ) : null}
        <span className="text-xs text-fg-subtle">
          {rows.length} {rows.length === 1 ? "message" : "messages"}
          {subagent.models[0] ? ` · ${subagent.models[0]}` : ""}
          {u ? ` · ${formatTokens(u.output_tokens)} out` : ""}
        </span>
      </summary>
      <div className="grid gap-3 border-t border-border p-3">
        {rows.slice(0, limit).map((row) => (
          <RowView key={row.key} row={row} depth={depth + 1} />
        ))}
        {rows.length > limit ? (
          <button
            type="button"
            onClick={() => setLimit((l) => l + 80)}
            className="justify-self-start rounded-md px-2 py-1 text-[13px] font-medium text-fg-muted hover:bg-bg-muted hover:text-fg"
          >
            Show {Math.min(80, rows.length - limit)} more of {rows.length - limit} remaining
          </button>
        ) : null}
      </div>
    </details>
  );
}

/** Renders any row kind. */
export const RowView = memo(function RowView({
  row,
  depth = 0,
}: {
  row: TraceRow;
  depth?: number;
}) {
  switch (row.kind) {
    case "user":
      return <UserMessageView message={row.message} turn={row.turn} />;
    case "assistant":
      return (
        <AssistantMessageView
          message={row.message}
          results={row.results}
          subagents={row.subagents}
          continued={row.continued}
        />
      );
    case "tool":
      return <OrphanToolView message={row.message} />;
    case "event":
      return <EventView message={row.message} />;
    case "subagent":
      return depth > 6 ? (
        <p className="text-xs text-fg-subtle">Nested subagent (too deep to display)</p>
      ) : (
        <SubagentView subagent={row.subagent} depth={depth + 1} />
      );
  }
});

export { AGENT_LABELS };
