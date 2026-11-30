"use client";

import type { ToolCallPart, ToolKind, ToolMessage } from "@traces-host/format";
import { type ComponentType, type ReactNode, useContext, useMemo, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import {
  BotIcon,
  CheckIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  CircleXIcon,
  ExternalIcon,
  FileIcon,
  FilePlusIcon,
  GlobeIcon,
  ListChecksIcon,
  MessageQuestionIcon,
  PencilIcon,
  PlugIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
} from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/format";
import { containsPlaceholder } from "@/lib/redaction-index";
import {
  describeToolCall,
  type EditModel,
  filePathArg,
  oneLine,
  parseNumberedLines,
  parseShellOutput,
  prettyJson,
  questionList,
  safeUrl,
  shellCommand,
  stripAnsi,
  subagentArgs,
  type TodoStatus,
  type ToolDescription,
  todoList,
  toolResultText,
  unwrapToolError,
  webArgs,
  workdirArg,
} from "@/lib/tool-view";
import { guessLanguage } from "@/lib/trace-rows";
import { CodeBlock } from "../code-block";
import { RichText } from "../redaction-chip";
import { useReveal } from "../reveal";
import {
  Chevron,
  ClampedMarkdown,
  ClippedNote,
  clip,
  OmittedImage,
  SectionLabel,
  ViewerPrefsContext,
} from "../shared";
import { DiffStat, FileDiffView } from "./diff-view";

type IconComponent = ComponentType<{ className?: string }>;

const KIND_ICONS: Record<ToolKind, IconComponent> = {
  shell: TerminalIcon,
  read: FileIcon,
  write: FilePlusIcon,
  edit: PencilIcon,
  search: SearchIcon,
  web: GlobeIcon,
  subagent: BotIcon,
  todo: ListChecksIcon,
  ask_user: MessageQuestionIcon,
  mcp: PlugIcon,
  other: WrenchIcon,
};

/** Lines of tool output shown before "Show all N lines". */
const OUTPUT_PREVIEW = 16;
/** File contents (reads, writes) get a little more room before collapsing. */
const FILE_PREVIEW = 24;

/**
 * One tool call with its result: a one-line header (what it did, at a glance) that expands into
 * a kind-specific body — diffs for edits, numbered file contents for reads, a checklist for
 * todos, and so on. `children` (subagents spawned by the call) render underneath.
 */
export function ToolCallView({
  call,
  result,
  startedAt,
  children,
}: {
  call: ToolCallPart;
  result?: ToolMessage;
  children?: ReactNode;
  /** Offset (ms) of the assistant message that issued the call, for the duration. */
  startedAt?: number | null;
}) {
  const prefs = useContext(ViewerPrefsContext);
  const d = useMemo(() => describeToolCall(call, result), [call, result]);
  const open = prefs.tools === "expanded" || (prefs.tools === "default" && d.defaultOpen);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  useReveal((category) => {
    if (detailsRef.current && containsPlaceholder([call.arguments, result], category))
      detailsRef.current.open = true;
  });
  const duration =
    typeof startedAt === "number" && typeof result?.t === "number" ? result.t - startedAt : null;
  return (
    <div className="my-1.5">
      <details
        key={`${prefs.version}`}
        ref={detailsRef}
        open={open}
        className={cn(
          "details-reset group rounded-md border bg-bg",
          result?.is_error ? "border-danger/30" : "border-border",
        )}
      >
        <ToolHeader call={call} result={result} d={d} duration={duration} />
        <div className="grid gap-3 border-t border-border p-3">
          <ToolBody call={call} result={result} d={d} />
        </div>
      </details>
      {children}
    </div>
  );
}

function ToolHeader({
  call,
  result,
  d,
  duration,
}: {
  call: ToolCallPart;
  result?: ToolMessage;
  d: ToolDescription;
  duration: number | null;
}) {
  const Icon = KIND_ICONS[d.display];
  const rawVerb = d.display === "other" || d.display === "mcp";
  return (
    <summary
      className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] select-none hover:bg-bg-subtle group-open:rounded-b-none"
      title={`${call.name} (${call.kind} tool)`}
    >
      <Chevron />
      <Icon className="h-3.5 w-3.5 text-fg-subtle" />
      <span className={cn("shrink-0 font-medium text-fg", rawVerb && "font-mono text-xs")}>
        {d.verb}
      </span>
      {d.tag ? (
        <span className="max-w-[10rem] shrink-0 truncate rounded bg-bg-muted px-1.5 font-mono text-[11px] leading-5 text-fg-muted">
          {d.tag}
        </span>
      ) : null}
      {d.summary ? (
        <span
          // The body shows the same text; redaction navigation stops there instead.
          data-redaction-nav="skip"
          className={cn(
            "min-w-0 flex-1 truncate text-fg-muted",
            d.summaryMono ? "font-mono text-xs" : "text-[13px]",
          )}
        >
          <RichText text={d.summary} />
        </span>
      ) : (
        <span className="flex-1" />
      )}
      <span className="flex shrink-0 items-center gap-2 text-xs text-fg-subtle">
        {d.edit?.type === "diff" ? (
          <DiffStat added={d.edit.added} removed={d.edit.removed} />
        ) : null}
        {d.edit?.type === "write" ? (
          <span className="tabular-nums">{d.edit.lines.toLocaleString("en-US")} lines</span>
        ) : null}
        {d.range ? <span className="font-mono tabular-nums">{d.range}</span> : null}
        {d.showName ? (
          <span className="hidden font-mono text-[11px] sm:inline">{call.name}</span>
        ) : null}
        {duration !== null && duration >= 1000 ? (
          <span className="font-mono text-[11px] tabular-nums" title="Time until the result">
            {formatDuration(duration)}
          </span>
        ) : null}
        <Status result={result} exitCode={d.exitCode} />
      </span>
    </summary>
  );
}

function Status({ result, exitCode }: { result?: ToolMessage; exitCode: number | null }) {
  if (!result) return <span className="text-xs text-fg-subtle">No result</span>;
  if (result.is_error)
    return <Badge tone="danger">{exitCode ? `Exit ${exitCode}` : "Error"}</Badge>;
  if (exitCode !== null && exitCode !== 0) return <Badge tone="warn">Exit {exitCode}</Badge>;
  return (
    <span className="text-success" title="Completed">
      <CheckIcon className="h-3.5 w-3.5" />
      <span className="sr-only">completed</span>
    </span>
  );
}

function ToolBody({
  call,
  result,
  d,
}: {
  call: ToolCallPart;
  result?: ToolMessage;
  d: ToolDescription;
}) {
  if (d.edit) return <EditBody call={call} edit={d.edit} result={result} />;
  switch (call.kind) {
    case "shell":
      return <ShellBody call={call} result={result} />;
    case "read":
      return <ReadBody call={call} result={result} />;
    case "search":
      return (
        <>
          <ArgsTable args={call.arguments} />
          {result ? <ToolOutput result={result} /> : null}
        </>
      );
    case "web":
      return <WebBody call={call} result={result} />;
    case "subagent":
      return <SubagentBody call={call} result={result} />;
    case "todo":
      return <TodoBody call={call} result={result} />;
    case "ask_user":
      return <AskBody call={call} result={result} />;
    default:
      return (
        <>
          <ArgsTable args={call.arguments} />
          {result ? <ToolOutput result={result} /> : null}
        </>
      );
  }
}

// ---------------------------------------------------------------------------------------------
// Kind bodies
// ---------------------------------------------------------------------------------------------

function ShellBody({ call, result }: { call: ToolCallPart; result?: ToolMessage }) {
  const command = shellCommand(call.arguments);
  const workdir = workdirArg(call.arguments);
  if (command === null)
    return (
      <>
        <ArgsTable args={call.arguments} />
        {result ? <ToolOutput result={result} /> : null}
      </>
    );
  return (
    <>
      <CodeBlock
        code={clip(command).text}
        lang="bash"
        label={
          workdir ? (
            <>
              <span className="text-fg-subtle">in </span>
              <RichText text={workdir} />
            </>
          ) : (
            "command"
          )
        }
        wrap
        previewLines={OUTPUT_PREVIEW}
      />
      {result ? <ToolOutput result={result} shell /> : null}
    </>
  );
}

function ReadBody({ call, result }: { call: ToolCallPart; result?: ToolMessage }) {
  const path = filePathArg(call.arguments);
  if (!result || result.is_error)
    return (
      <>
        <ArgsTable args={call.arguments} />
        {result ? <ToolOutput result={result} /> : null}
      </>
    );
  return <ToolOutput result={result} path={path} />;
}

function EditBody({
  call,
  edit,
  result,
}: {
  call: ToolCallPart;
  edit: EditModel;
  result?: ToolMessage;
}) {
  return (
    <>
      {edit.type === "diff" ? (
        edit.files.map((f, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: files are positional within a patch
          <FileDiffView key={i} file={f} />
        ))
      ) : (
        <CodeBlock
          code={clip(edit.content).text}
          lang={guessLanguage({ path: edit.path })}
          label={edit.path ? <RichText text={edit.path} /> : "content"}
          startLine={edit.content ? 1 : null}
          previewLines={FILE_PREVIEW}
        />
      )}
      {call.kind === "shell" && workdirArg(call.arguments) ? (
        <p className="font-mono text-xs text-fg-subtle">
          in <RichText text={workdirArg(call.arguments)!} />
        </p>
      ) : null}
      {result ? <ResultNote result={result} /> : null}
    </>
  );
}

function WebBody({ call, result }: { call: ToolCallPart; result?: ToolMessage }) {
  const w = webArgs(call.arguments);
  const href = safeUrl(w.url);
  const shown = new Set([
    "url",
    "uri",
    "urls",
    "query",
    "q",
    "search_query",
    "search_term",
    "prompt",
  ]);
  return (
    <>
      {w.url ? (
        <p className="flex min-w-0 items-center gap-1.5 font-mono text-xs">
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="nofollow noopener noreferrer ugc"
              className="inline-flex min-w-0 items-center gap-1 text-accent-text hover:underline"
            >
              <span className="truncate">
                <RichText text={w.url} />
              </span>
              <ExternalIcon className="h-3 w-3" />
            </a>
          ) : (
            <span className="break-all">
              <RichText text={w.url} />
            </span>
          )}
        </p>
      ) : null}
      {w.query ? (
        <p className="text-[13px] text-fg">
          <span className="text-fg-subtle">Query: </span>
          <RichText text={w.query} />
        </p>
      ) : null}
      {w.prompt ? (
        <p className="text-[13px] text-fg-muted">
          <span className="text-fg-subtle">Prompt: </span>
          <RichText text={oneLine(w.prompt, 600)} />
        </p>
      ) : null}
      <ArgsTable args={call.arguments} omit={shown} />
      {result ? <ToolOutput result={result} markdown /> : null}
    </>
  );
}

function SubagentBody({ call, result }: { call: ToolCallPart; result?: ToolMessage }) {
  const s = subagentArgs(call.arguments);
  const omit = new Set([
    "subagent_type",
    "agent_type",
    "agent_name",
    "agent",
    "description",
    "task_name",
    "name",
    "title",
    "prompt",
    "message",
    "objective",
    "task",
    "instructions",
    "query",
    "input",
  ]);
  return (
    <>
      {s.prompt ? (
        <div className="grid gap-1">
          <SectionLabel>Prompt</SectionLabel>
          <ClampedMarkdown text={s.prompt} />
        </div>
      ) : null}
      <ArgsTable args={call.arguments} omit={omit} />
      {result ? <ToolOutput result={result} markdown label="Result" /> : null}
    </>
  );
}

const TODO_ICON: Record<TodoStatus, { icon: IconComponent; className: string; label: string }> = {
  completed: { icon: CircleCheckIcon, className: "text-success", label: "Done" },
  in_progress: { icon: CircleDotIcon, className: "text-info", label: "In progress" },
  pending: { icon: CircleIcon, className: "text-fg-subtle", label: "Pending" },
  cancelled: { icon: CircleXIcon, className: "text-fg-subtle", label: "Cancelled" },
};

function TodoBody({ call, result }: { call: ToolCallPart; result?: ToolMessage }) {
  const list = todoList(call.arguments);
  if (!list)
    return (
      <>
        <ArgsTable args={call.arguments} />
        {result ? <ToolOutput result={result} /> : null}
      </>
    );
  return (
    <>
      {list.note ? (
        <p className="text-[13px] text-fg-muted">
          <RichText text={list.note} />
        </p>
      ) : null}
      {list.items.length === 0 ? (
        <p className="text-xs text-fg-subtle italic">Empty list</p>
      ) : (
        <ul className="grid gap-1">
          {list.items.map((item, i) => {
            const s = TODO_ICON[item.status];
            const Icon = s.icon;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: list items are positional
              <li key={i} className="flex items-start gap-2 text-[13px] leading-5">
                <Icon className={cn("mt-0.5 h-4 w-4", s.className)} />
                <span className="sr-only">{s.label}: </span>
                <span
                  className={cn(
                    item.status === "completed" &&
                      "text-fg-subtle line-through decoration-fg-subtle/50",
                    item.status === "cancelled" && "text-fg-subtle line-through",
                    item.status === "in_progress" && "font-medium text-fg",
                    item.status === "pending" && "text-fg-muted",
                  )}
                >
                  <RichText text={item.text} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {result?.is_error ? <ToolOutput result={result} /> : null}
    </>
  );
}

function AskBody({ call, result }: { call: ToolCallPart; result?: ToolMessage }) {
  const qs = questionList(call.arguments);
  if (!qs)
    return (
      <>
        <ArgsTable args={call.arguments} />
        {result ? <ToolOutput result={result} /> : null}
      </>
    );
  return (
    <>
      <ol className="grid gap-3">
        {qs.map((q, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: questions are positional
          <li key={i} className="grid gap-1.5">
            <p className="text-[13px] text-fg">
              {q.header ? <Badge className="mr-1.5 align-[1px]">{q.header}</Badge> : null}
              <RichText text={q.question} />
              {q.multiSelect ? (
                <span className="ml-1.5 text-xs text-fg-subtle">(multiple choice)</span>
              ) : null}
            </p>
            {q.options.length ? (
              <ul className="grid gap-1 pl-1">
                {q.options.map((o, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: options are positional
                  <li key={j} className="flex gap-2 text-[13px] leading-5">
                    <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-border-strong" />
                    <span>
                      <span className="font-medium text-fg">
                        <RichText text={o.label} />
                      </span>
                      {o.description ? (
                        <span className="text-fg-subtle">
                          {" — "}
                          <RichText text={o.description} />
                        </span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ol>
      {result ? <ToolOutput result={result} label="Answer" markdown /> : null}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------------------------

type Args = Record<string, unknown>;

/** A scalar shown inline in the argument table (short, single line). */
function inlineValue(v: unknown): string | null {
  if (v === null) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "string" && v.length <= 240 && !v.includes("\n")) return v;
  if (
    Array.isArray(v) &&
    v.length <= 8 &&
    v.every((x) => typeof x === "string" && x.length <= 60 && !x.includes("\n"))
  )
    return (v as string[]).join(", ");
  return null;
}

/**
 * Arguments as a compact key/value list. Short scalars render inline; long text and nested
 * values get their own code block.
 */
function ArgsTable({ args, omit }: { args: Args; omit?: ReadonlySet<string> }) {
  const entries = Object.entries(args).filter(([k, v]) => v !== undefined && !omit?.has(k));
  if (entries.length === 0) return null;
  const inline: [string, string][] = [];
  const blocks: [string, unknown][] = [];
  for (const [k, v] of entries) {
    const s = inlineValue(v);
    if (s !== null) inline.push([k, s]);
    else blocks.push([k, v]);
  }
  return (
    <div className="grid gap-2">
      {inline.length ? (
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
          {inline.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="font-mono text-fg-subtle">{k}</dt>
              <dd className="font-mono break-all whitespace-pre-wrap text-fg">
                {v === "" ? (
                  <span className="text-fg-subtle italic">(empty)</span>
                ) : (
                  <RichText text={v} />
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {blocks.map(([k, v]) => {
        const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
        const lang = typeof v === "string" ? guessLanguage({ text: v }) : "json";
        return (
          <CodeBlock
            key={k}
            code={clip(text ?? "").text}
            lang={lang === "text" ? null : lang}
            label={k}
            wrap
            previewLines={OUTPUT_PREVIEW}
          />
        );
      })}
    </div>
  );
}

interface CodeView {
  kind: "code";
  code: string;
  lang: string;
  startLine: number | null;
  clipped: number;
  exitCode: number | null;
  wallTime: string | null;
  /** Unnumbered note after numbered file contents. */
  trailing: string | null;
}

/**
 * A tool result. `shell` splits off agent-added exit code / timing headers, `path` renders file
 * contents with real line numbers, `markdown` renders prose (web pages, subagent reports).
 */
export function ToolOutput({
  result,
  shell = false,
  path = null,
  markdown = false,
  label = "Output",
}: {
  result: ToolMessage;
  shell?: boolean;
  path?: string | null;
  markdown?: boolean;
  label?: string;
}) {
  const raw = useMemo(() => toolResultText(result), [result]);
  const view = useMemo(() => {
    const { text, clipped } = clip(unwrapToolError(stripAnsi(raw)));
    const code = (body: string, lang: string, extra?: Partial<CodeView>): CodeView => ({
      kind: "code",
      code: body,
      lang,
      startLine: null,
      clipped,
      exitCode: null,
      wallTime: null,
      trailing: null,
      ...extra,
    });
    if (shell) {
      const s = parseShellOutput(text);
      return code(s.body, guessLanguage({ text: s.body }), {
        exitCode: s.exitCode,
        wallTime: s.wallTime,
      });
    }
    if (markdown && !result.is_error) return { kind: "markdown" as const, code: text, clipped };
    const numbered = markdown ? null : parseNumberedLines(text);
    if (numbered)
      return code(numbered.code, guessLanguage({ path, text: numbered.code }), {
        startLine: numbered.startLine,
        trailing: numbered.trailing,
      });
    const pretty = prettyJson(text);
    if (pretty) return code(pretty, "json");
    return code(text, guessLanguage({ path, text }));
  }, [raw, shell, path, markdown, result.is_error]);
  const images = result.content.filter((p) => p.type === "image");

  let body: ReactNode;
  if (view.kind === "markdown") {
    body = view.code.trim() ? (
      <div className="grid gap-1">
        <SectionLabel>{label}</SectionLabel>
        <ClampedMarkdown text={view.code} />
      </div>
    ) : null;
  } else if (view.code.trim() === "") {
    body = images.length ? null : (
      <p className="text-xs text-fg-subtle italic">
        {result.is_error ? "Failed with no output" : "(no output)"}
        {view.exitCode ? ` · exit ${view.exitCode}` : ""}
      </p>
    );
  } else {
    const lang = view.lang === "text" ? null : view.lang;
    body = (
      <CodeBlock
        code={view.code}
        lang={lang}
        label={
          path ? <RichText text={path} /> : <span className="font-sans">{label.toLowerCase()}</span>
        }
        headerExtra={
          <>
            {result.is_error ? <Badge tone="danger">Error</Badge> : null}
            {view.exitCode !== null && view.exitCode !== 0 && !result.is_error ? (
              <Badge tone="warn">Exit {view.exitCode}</Badge>
            ) : null}
            {view.wallTime ? <span className="font-mono tabular-nums">{view.wallTime}</span> : null}
          </>
        }
        className={result.is_error ? "border-danger/30" : undefined}
        startLine={view.startLine}
        previewLines={path ? FILE_PREVIEW : OUTPUT_PREVIEW}
        wrap={view.startLine === null && lang === null}
      />
    );
  }

  return (
    <div className="grid gap-1.5">
      {body}
      {view.kind === "code" && view.trailing ? (
        <p className="text-xs text-fg-subtle">
          <RichText text={oneLine(view.trailing, 400)} />
        </p>
      ) : null}
      <ClippedNote clipped={view.clipped} />
      {images.map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional
        <OmittedImage key={i} mime={p.type === "image" ? p.mime : null} />
      ))}
    </div>
  );
}

/**
 * Edit/write results are mostly boilerplate ("The file … has been updated"); show them as a
 * one-line note, or in full when the edit failed.
 */
function ResultNote({ result }: { result: ToolMessage }) {
  if (result.is_error) return <ToolOutput result={result} />;
  const text = unwrapToolError(toolResultText(result)).trim();
  if (!text) return null;
  const first = text.split("\n", 1)[0]!;
  return (
    <p className="text-xs text-fg-subtle" title={text.length > 400 ? undefined : text}>
      <RichText text={oneLine(first, 200)} />
      {text.length > first.length ? " …" : ""}
    </p>
  );
}
