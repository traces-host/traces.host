"use client";

import {
  AGENT_LABELS,
  type AssistantMessage,
  type EventMessage,
  type Subagent,
  type ToolCallPart,
  type ToolMessage,
  type UserMessage,
} from "@traces-host/format";
import { createContext, memo, type ReactNode, useContext, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { buttonClasses } from "@/components/ui/button";
import { CheckIcon, ChevronRightIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { formatDuration, formatTokens } from "@/lib/format";
import { buildRows, guessLanguage, type TraceRow } from "@/lib/trace-rows";
import { CodeBlock } from "./code-block";
import { Markdown } from "./markdown";
import { RichText } from "./redaction-chip";

export interface ViewerPrefs {
  expandTools: boolean;
  expandReasoning: boolean;
  /** Bumped when the user toggles "expand/collapse all" so <details> remount with new defaults. */
  version: number;
}

export const ViewerPrefsContext = createContext<ViewerPrefs>({
  expandTools: false,
  expandReasoning: false,
  version: 0,
});

const MAX_INLINE_CHARS = 200_000;

function clip(text: string): { text: string; clipped: number } {
  if (text.length <= MAX_INLINE_CHARS) return { text, clipped: 0 };
  return { text: text.slice(0, MAX_INLINE_CHARS), clipped: text.length - MAX_INLINE_CHARS };
}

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
        "text-label-large",
        tone === "user" && "text-on-surface",
        tone === "assistant" && "text-on-surface",
        tone === "tool" && "text-on-surface-variant",
        tone === "event" && "text-on-surface-subtle",
      )}
    >
      {children}
    </span>
  );
}

function Offset({ t }: { t?: number | null }) {
  if (t === null || t === undefined) return null;
  return (
    <span
      className="font-mono text-label-small font-normal text-on-surface-subtle tabular-nums"
      title="Time since start"
    >
      +{formatDuration(t)}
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
    <div className="rounded-md bg-surface-container px-4 py-3">
      <div className="mb-1 flex items-center gap-2">
        <RoleLabel tone="user">User</RoleLabel>
        <a
          href={`#turn-${turn}`}
          className="text-body-small text-on-surface-subtle tabular-nums hover:text-on-surface hover:underline"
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

function OmittedImage({ mime }: { mime: string | null }) {
  return (
    <span className="my-1 inline-flex items-center gap-1.5 rounded-xs border border-dashed border-outline px-2 py-1 text-body-small text-on-surface-subtle">
      Image omitted{mime ? ` (${mime})` : ""} — images are never uploaded
    </span>
  );
}

function ReasoningBlock({ text, form }: { text: string; form: "raw" | "summary" }) {
  const prefs = useContext(ViewerPrefsContext);
  const preview = text.replace(/\s+/g, " ").slice(0, 160);
  return (
    <details key={prefs.version} open={prefs.expandReasoning} className="details-reset group my-2">
      <summary
        className="state-layer -mx-2 flex cursor-pointer items-center gap-1.5 rounded-sm px-2 py-1.5 text-body-medium text-on-surface-subtle select-none hover:text-on-surface-variant"
        title={
          form === "raw"
            ? "Raw provider chain-of-thought"
            : "Summarized thinking (not the raw chain-of-thought)"
        }
      >
        <Chevron />
        <span className="shrink-0 text-label-large">
          {form === "raw" ? "Reasoning" : "Reasoning summary"}
        </span>
        <span className="min-w-0 flex-1 truncate italic group-open:hidden">{preview}</span>
      </summary>
      <div className="mt-1 ml-[7px] border-l-2 border-outline-variant pl-4 text-on-surface-variant">
        <Markdown text={clip(text).text} />
      </div>
    </details>
  );
}

function Chevron() {
  return (
    <ChevronRightIcon className="h-3.5 w-3.5 text-on-surface-subtle transition-transform duration-150 group-open:rotate-90" />
  );
}

const SUMMARY_KEYS = [
  "command",
  "cmd",
  "file_path",
  "filePath",
  "path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
  "input",
];

function summarizeArgs(args: Record<string, unknown>): string {
  for (const k of SUMMARY_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.replace(/\s+/g, " ").slice(0, 160);
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ").slice(0, 160);
  }
  const first = Object.values(args).find((v) => typeof v === "string") as string | undefined;
  return first ? first.replace(/\s+/g, " ").slice(0, 160) : "";
}

function stringArg(args: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ");
  }
  return null;
}

function ToolArgs({ call }: { call: ToolCallPart }) {
  const a = call.arguments;
  const path = stringArg(a, "file_path", "filePath", "path");
  const command = stringArg(a, "command", "cmd");
  const oldStr = stringArg(a, "old_string", "oldString");
  const newStr = stringArg(a, "new_string", "newString");
  const content = stringArg(a, "content");
  const rawInput = stringArg(a, "input");
  if (call.kind === "shell" && command)
    return <CodeBlock code={command} lang="bash" maxHeight="16rem" wrap />;
  if (oldStr !== null && newStr !== null) {
    const lang = guessLanguage({ path });
    return (
      <div className="grid gap-2">
        {path ? (
          <p className="font-mono text-body-small break-all text-on-surface-variant">
            <RichText text={path} />
          </p>
        ) : null}
        <CodeBlock code={oldStr} lang={lang} label="before" maxHeight="16rem" />
        <CodeBlock code={newStr} lang={lang} label="after" maxHeight="16rem" />
      </div>
    );
  }
  if (content !== null && path) {
    return (
      <div className="grid gap-2">
        <p className="font-mono text-body-small break-all text-on-surface-variant">
          <RichText text={path} />
        </p>
        <CodeBlock code={clip(content).text} lang={guessLanguage({ path })} maxHeight="20rem" />
      </div>
    );
  }
  if (rawInput !== null && Object.keys(a).length === 1) {
    return (
      <CodeBlock
        code={clip(rawInput).text}
        lang={guessLanguage({ text: rawInput })}
        maxHeight="20rem"
        wrap
      />
    );
  }
  return (
    <CodeBlock code={clip(JSON.stringify(a, null, 2)).text} lang="json" maxHeight="20rem" wrap />
  );
}

function ToolResult({ result, call }: { result: ToolMessage; call?: ToolCallPart }) {
  const text = result.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
  const images = result.content.filter((p) => p.type === "image");
  const { text: shown, clipped } = clip(text);
  const path = call ? stringArg(call.arguments, "file_path", "filePath", "path") : null;
  const lang =
    call?.kind === "read" ? guessLanguage({ path, text: shown }) : guessLanguage({ text: shown });
  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-2 text-body-small text-on-surface-subtle">
        <span className="font-medium">Output</span>
        {result.is_error ? <Badge tone="danger">Error</Badge> : null}
        <Offset t={result.t} />
      </div>
      {shown ? (
        <CodeBlock
          code={shown}
          lang={lang === "text" ? null : lang}
          className={result.is_error ? "border-error/30" : undefined}
          maxHeight="24rem"
          wrap={lang === "text"}
        />
      ) : (
        <p className="text-body-small text-on-surface-subtle italic">(empty output)</p>
      )}
      {clipped > 0 ? (
        <p className="text-body-small text-on-surface-subtle">
          …{clipped.toLocaleString("en-US")} more characters (download the trace for the full
          output)
        </p>
      ) : null}
      {images.map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional
        <OmittedImage key={i} mime={p.type === "image" ? p.mime : null} />
      ))}
    </div>
  );
}

function ToolCallView({
  call,
  result,
  subagents,
}: {
  call: ToolCallPart;
  result?: ToolMessage;
  subagents?: Subagent[];
}) {
  const prefs = useContext(ViewerPrefsContext);
  const summary = summarizeArgs(call.arguments);
  return (
    <div className="my-1.5">
      <details
        key={prefs.version}
        open={prefs.expandTools}
        className={cn(
          "details-reset group rounded-md border bg-surface",
          result?.is_error ? "border-error/30" : "border-outline-variant",
        )}
      >
        <summary
          className="state-layer flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-body-medium select-none group-open:rounded-b-none"
          title={`${call.kind} tool`}
        >
          <Chevron />
          <span className="shrink-0 font-mono text-body-small font-medium text-on-surface">
            {call.name}
          </span>
          {summary ? (
            <span className="min-w-0 flex-1 truncate font-mono text-body-small text-on-surface-subtle">
              <RichText text={summary} />
            </span>
          ) : (
            <span className="flex-1" />
          )}
          {result ? (
            result.is_error ? (
              <Badge tone="danger">Error</Badge>
            ) : (
              <span className="text-success" title="Completed">
                <CheckIcon className="h-3.5 w-3.5" />
                <span className="sr-only">completed</span>
              </span>
            )
          ) : (
            <span className="text-body-small text-on-surface-subtle">No result</span>
          )}
        </summary>
        <div className="grid gap-3 border-t border-outline-variant p-3">
          <ToolArgs call={call} />
          {result ? <ToolResult result={result} call={call} /> : null}
        </div>
      </details>
      {subagents?.map((s) => (
        <SubagentView key={s.id} subagent={s} />
      ))}
    </div>
  );
}

export const AssistantMessageView = memo(function AssistantMessageView({
  message,
  results,
  subagents,
}: {
  message: AssistantMessage;
  results: Record<string, ToolMessage>;
  subagents: Record<string, Subagent[]>;
}) {
  const u = message.usage;
  return (
    <div className="px-1">
      <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <RoleLabel tone="assistant">Assistant</RoleLabel>
        {message.model ? (
          <span className="font-mono text-label-small font-normal text-on-surface-subtle">
            {message.model}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-3">
          {u && (u.input_tokens !== null || u.output_tokens !== null) ? (
            <span
              className="font-mono text-label-small font-normal text-on-surface-subtle tabular-nums"
              title="input / output tokens for this message"
            >
              {formatTokens(u.input_tokens)} in · {formatTokens(u.output_tokens)} out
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
              <ToolCallView
                key={p.id}
                call={p}
                result={results[p.id]}
                subagents={subagents[p.id]}
              />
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
    <div className="rounded-md border border-outline-variant p-3">
      <div className="mb-1.5 flex items-center gap-2">
        <RoleLabel tone="tool">Tool</RoleLabel>
        <span className="font-mono text-body-small text-on-surface">{message.name}</span>
      </div>
      <ToolResult result={message} />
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
  return (
    <div className="flex items-start gap-3 py-1">
      <div className="mt-2.5 h-px min-w-6 flex-1 bg-outline-variant" aria-hidden="true" />
      <div
        className={cn(
          "max-w-[85%] text-center text-body-small",
          message.event === "error" ? "text-error" : "text-on-surface-subtle",
        )}
      >
        <span className="font-medium">{EVENT_LABELS[message.event]}</span>
        {long ? (
          <details className="mt-1 text-left">
            <summary className="cursor-pointer text-center hover:text-on-surface hover:underline">
              Show summary
            </summary>
            <div className="mt-2 rounded-md bg-surface-container-low p-3 text-on-surface-variant">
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
      <div className="mt-2.5 h-px min-w-6 flex-1 bg-outline-variant" aria-hidden="true" />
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
  const u = subagent.usage;
  return (
    <details className="details-reset group mt-1.5 ml-3 rounded-md border border-outline-variant bg-surface-container-low sm:ml-5">
      <summary className="state-layer flex cursor-pointer flex-wrap items-center gap-2 rounded-md px-3 py-2 text-body-medium select-none group-open:rounded-b-none">
        <Chevron />
        <span className="text-label-large">Subagent</span>
        {subagent.agent_type ? (
          <span className="font-mono text-body-small text-on-surface-variant">
            {subagent.agent_type}
          </span>
        ) : null}
        <span className="text-body-small text-on-surface-subtle">
          {rows.length} {rows.length === 1 ? "message" : "messages"}
          {subagent.models[0] ? ` · ${subagent.models[0]}` : ""}
          {u ? ` · ${formatTokens(u.output_tokens)} out` : ""}
        </span>
      </summary>
      <div className="grid gap-3 border-t border-outline-variant p-3">
        {rows.slice(0, limit).map((row) => (
          <RowView key={row.key} row={row} depth={depth + 1} />
        ))}
        {rows.length > limit ? (
          <button
            type="button"
            onClick={() => setLimit((l) => l + 80)}
            className={buttonClasses({
              variant: "ghost",
              size: "sm",
              className: "justify-self-start",
            })}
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
        />
      );
    case "tool":
      return <OrphanToolView message={row.message} />;
    case "event":
      return <EventView message={row.message} />;
    case "subagent":
      return depth > 6 ? (
        <p className="text-body-small text-on-surface-subtle">
          Nested subagent (too deep to display)
        </p>
      ) : (
        <SubagentView subagent={row.subagent} depth={depth + 1} />
      );
  }
});

export { AGENT_LABELS };
