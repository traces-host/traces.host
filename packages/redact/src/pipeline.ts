import {
  cleanAgentVersion,
  cleanImageMime,
  DEFAULT_MAX_TOOL_RESULT_BYTES,
  DERIVED_TITLE_MAX,
  deriveTitle,
  forEachTraceString,
  type Message,
  mapTraceStrings,
  type RedactionCategory,
  refreshDerived,
  type StringContext,
  type Subagent,
  TITLE_MAX,
  type ToolCallPart,
  type Trace,
  truncateTitle,
  truncateToolResults,
  utf8Length,
} from "@traces-host/format";
import {
  type Detection,
  maskValue,
  PLACEHOLDER_SPAN_RE,
  PRIORITY,
  placeholderSpans,
  type TrustedPlaceholders,
} from "./detect/common.js";
import {
  classifyToolCall,
  isSensitiveContentArg,
  placeholderKind,
  type SensitiveAccess,
} from "./detect/files.js";
import { type CompiledHints, compileHints } from "./detect/hints.js";
import {
  isPublicMcpServer,
  mcpServerSpan,
  normalizeModel,
  privateServerTerms,
} from "./detect/names.js";
import { commentSpans, entityToDetection, proseSpans } from "./detect/ner.js";
import { wslWindowsHomes } from "./detect/paths.js";
import {
  detectNameArgument,
  detectStructuredNames,
  type NameSink,
  nameTraceTerms,
  pairTraceTerms,
} from "./detect/structured-names.js";
import { type TraceTerm, TraceTerms } from "./detect/trace-terms.js";
import { applyDetections, PlaceholderAllocator } from "./placeholders.js";
import { resolveDetections } from "./resolve.js";
import { type ScanContext, Scanner } from "./scan.js";
import { mergeShapes } from "./shape.js";
import { placeholdersIn } from "./trace-text.js";
import type {
  NerBackend,
  RedactionReport,
  RedactOptions,
  RedactResult,
  RiskFlag,
  VerificationFinding,
} from "./types.js";
import { literalCheck } from "./verify-literal.js";
import { REDACTOR_VERSION } from "./version.js";

const NATURAL_FIELDS = new Set<StringContext["field"]>([
  "user_text",
  "assistant_text",
  "reasoning",
  "compaction",
  "event_text",
  "title",
]);
/** Tool names stay structural: only identity hints (and the MCP server rule) apply to them. */
const HINTS_ONLY_FIELDS = new Set<StringContext["field"]>(["tool_name"]);
const LONG_SHA_RE = /(?<![0-9A-Za-z_])[0-9a-fA-F]{40}(?![0-9A-Za-z_])/g;
const DEFAULT_MAX_NER_BYTES = 2 * 1024 * 1024;
const NER_BATCH_TEXTS = 32;
const NER_BATCH_BYTES = 256 * 1024;

type Counts = Partial<Record<RedactionCategory, number>>;

interface Item {
  value: string;
  ctx: StringContext;
  scan: ScanContext;
  dets: Detection[];
  /** Whole-string replacement (sensitive file content). */
  replaceWith?: string;
}

/** Extracts the shell command text from a tool call, if any. */
function commandText(call: ToolCallPart | undefined): string {
  if (!call) return "";
  const a = call.arguments ?? {};
  const parts: string[] = [];
  for (const k of ["command", "cmd", "script", "input"]) {
    const v = a[k];
    if (typeof v === "string") parts.push(v);
    else if (Array.isArray(v)) parts.push(v.filter((x) => typeof x === "string").join(" "));
  }
  return parts.join(" ");
}

function filePathOf(call: ToolCallPart | undefined): string | undefined {
  if (!call) return undefined;
  const a = call.arguments ?? {};
  for (const k of [
    "file_path",
    "path",
    "filePath",
    "file",
    "filename",
    "notebook_path",
    "target_file",
  ]) {
    const v = a[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

const GIT_CMD_RE = /(?:^|[\s;&|(])(?:git|gh)\s/;

/** Scan context for an integer argument: digit-only checks, keyed by the argument's path. */
function numericScan(ctx: StringContext): ScanContext {
  return { numeric: true, argName: (ctx.argPath ?? "").replace(/\[\d+\]/g, "") };
}

function bump(counts: Counts, c: RedactionCategory, n = 1) {
  counts[c] = (counts[c] ?? 0) + n;
}

/** Counts merged with counts recorded by earlier passes. */
function mergeCounts(a: Counts | undefined, b: Counts): Counts {
  const out: Counts = { ...(a ?? {}) };
  for (const [k, v] of Object.entries(b) as [RedactionCategory, number][])
    if (v) out[k] = (out[k] ?? 0) + v;
  return out;
}

function isBlocking(d: Detection): boolean {
  if (d.fakeSha) return false;
  return d.confidence === "high";
}

class Redactor {
  readonly hints: CompiledHints;
  readonly scanner: Scanner;
  readonly alloc = new PlaceholderAllocator();
  readonly counts: Counts = {};
  readonly accessByCall = new Map<ToolCallPart, SensitiveAccess | null>();
  readonly sensitiveKinds = new Set<string>();
  readonly rulesApplied = new Map<string, number>();
  /** Detections per argument key: the same few keys repeat across every tool call. */
  private readonly keyDetections = new Map<string, Detection[]>();
  /** Values redacted wherever they appear once found anywhere (names from structured output). */
  readonly traceTerms = new TraceTerms();
  nerPersons = 0;
  nerEntities = 0;

  constructor(readonly opts: RedactOptions) {
    this.hints = compileHints(opts.hints, opts.keepProjectName ?? false);
    this.scanner = new Scanner(this.hints);
  }

  /**
   * Placeholders minted in this run, whole-string replacements, and (when re-redacting) the
   * numbered placeholders of earlier passes. Nothing else that looks like a placeholder is
   * skipped by detection or verification.
   */
  get trusted(): TrustedPlaceholders {
    return this.alloc.trusted;
  }

  /** Trusts the numbered placeholders an earlier pass left in `trace` (never the `: text` form). */
  trustPriorPass(trace: Trace): void {
    if (!trace.redaction) return;
    for (const ph of placeholdersIn(trace)) this.alloc.trusted.add(ph);
  }

  access(call: ToolCallPart): SensitiveAccess | null {
    let a = this.accessByCall.get(call);
    if (a === undefined) {
      a = classifyToolCall(call);
      this.accessByCall.set(call, a);
    }
    return a;
  }

  prepare(value: string, ctx: StringContext): Item {
    const call = ctx.toolCall;
    const item: Item = { value, ctx, scan: {}, dets: [] };
    if (call && (ctx.field === "tool_result" || ctx.field === "tool_args")) {
      const access = this.access(call);
      // Keys and numbers are scanned like any value but never replaced as file content.
      if (access && !ctx.argKey && !ctx.numeric) {
        if (ctx.field === "tool_result" || isSensitiveContentArg(call, ctx.argPath, access)) {
          item.replaceWith = `[REDACTED_FILE_CONTENT: ${placeholderKind(this.safeKind(access.kind))}]`;
          this.alloc.trusted.add(item.replaceWith);
          if (ctx.field === "tool_result") this.sensitiveKinds.add(this.safeKind(access.kind));
          return item;
        }
      }
      item.scan.gitContext = GIT_CMD_RE.test(` ${commandText(call)}`);
      if (ctx.field === "tool_result") item.scan.filePath = filePathOf(call);
    }
    if (HINTS_ONLY_FIELDS.has(ctx.field)) item.scan.hintsOnly = true;
    if (ctx.field === "model") item.scan.model = true;
    if (ctx.numeric) Object.assign(item.scan, numericScan(ctx));
    if (ctx.argKey) {
      const k = `${item.scan.gitContext ? 1 : 0}\u0000${value}`;
      let dets = this.keyDetections.get(k);
      if (!dets) {
        dets = this.scanner.detect(value, item.scan);
        this.keyDetections.set(k, dets);
      }
      item.dets = [...dets];
      return item;
    }
    item.dets = this.scanner.detect(value, item.scan);
    if (ctx.field === "tool_result" || ctx.field === "tool_args") this.structuredNames(item);
    return item;
  }

  /**
   * Names of people in JSON fields, YAML and TOML values, keyword arguments, SQL inserts, table
   * columns and name-like arguments (docs/plans/PRODUCTION_READINESS_PLAN.md §R16). Names that
   * pass `nameTraceTerms` (and first and last names read from the same object or row) are also
   * redacted everywhere else in the trace, in any case and across any whitespace.
   */
  private structuredNames(item: Item): void {
    if (item.ctx.numeric) return;
    const term = (key: string): TraceTerm => ({
      label: "PERSON",
      category: "person",
      rule: "structured-name",
      key,
      confidence: "medium",
      priority: PRIORITY.person,
    });
    const sink: NameSink = {
      name: (d, value, key) => {
        // The uploader's own name (and any other identity hint) is already a hint everywhere.
        if (d.category !== "person" || d.persona) return;
        const terms = nameTraceTerms(value, key);
        if (terms.length === 0) return;
        const t = { ...term(d.key ?? value.toLowerCase()), label: d.label };
        for (const v of terms) this.traceTerms.addName(v, t);
        // A JSON-escaped literal (`Jos\u00e9 \u00c1lvarez`) also appears escaped elsewhere.
        const raw = item.value.slice(d.start, d.end);
        if (raw !== value) this.traceTerms.add(raw, t);
      },
      pair: (first, last) => {
        if (this.hints.termFor(`${first} ${last}`)?.persona) return;
        const t = term(`${first} ${last}`.toLowerCase().replace(/\s+/g, " "));
        for (const v of pairTraceTerms(first, last)) this.traceTerms.addName(v, t);
      },
    };
    const found: Detection[] = [];
    detectStructuredNames(item.value, this.hints, found, sink);
    if (item.ctx.field === "tool_args" && item.ctx.argPath)
      detectNameArgument(item.value, item.ctx.argPath, this.hints, found, sink);
    item.dets.push(...found);
  }

  /** Adds trace-wide term matches to an item (after pass 1, once every term is known). */
  addTraceTerms(item: Item): void {
    if (item.replaceWith !== undefined || item.ctx.numeric) return;
    this.traceTerms.detect(item.value, item.dets);
  }

  /** File kinds are basenames; never let an identity hint leak through the placeholder. */
  private safeKind(kind: string): string {
    const probe: Detection[] = [];
    this.hints.detectTerms(kind, probe);
    if (probe.length === 0) return kind;
    const ext = /(\.[A-Za-z0-9]+)$/.exec(kind)?.[1];
    return ext ? `file${ext}` : "file";
  }

  tally(applied: Detection[]) {
    for (const d of applied) {
      bump(this.counts, d.category);
      this.rulesApplied.set(d.rule, (this.rulesApplied.get(d.rule) ?? 0) + 1);
    }
  }

  /** Applies an item's detections, rescanning when overlap resolution dropped something. */
  apply(item: Item, value: string): string {
    if (item.replaceWith !== undefined) {
      if (value !== item.replaceWith) bump(this.counts, "file_content");
      return item.replaceWith;
    }
    if (item.dets.length === 0) return value;
    const { accepted, dropped } = resolveDetections(
      item.dets,
      placeholderSpans(value, this.trusted),
    );
    const first = applyDetections(value, accepted, this.alloc);
    this.tally(first.applied);
    let text = first.text;
    let needRescan = dropped > 0;
    for (let round = 0; needRescan && round < 2; round++) {
      const again = this.scanner.detect(text, item.scan).filter((d) => !d.fakeSha);
      if (!item.scan.numeric) this.traceTerms.detect(text, again);
      const r = resolveDetections(again, placeholderSpans(text, this.trusted));
      if (r.accepted.length === 0) break;
      const ap = applyDetections(text, r.accepted, this.alloc);
      this.tally(ap.applied);
      text = ap.text;
      needRescan = r.dropped > 0;
    }
    return text;
  }

  /**
   * Tool names: identity hints only, plus the server part of `mcp__<server>__<tool>` unless
   * the server is on the public allowlist (docs/plans/BETA_READINESS_PLAN.md R7).
   */
  redactToolName(name: string): string {
    const dets = this.scanner.detect(name, { hintsOnly: true });
    this.traceTerms.detect(name, dets);
    const mcp = privateMcpServer(name);
    if (mcp) dets.push(mcp);
    if (dets.length === 0) return name;
    const { accepted } = resolveDetections(dets, placeholderSpans(name, this.trusted));
    const r = applyDetections(name, accepted, this.alloc);
    this.tally(r.applied);
    return r.text;
  }

  /** Model ids outside messages (subagent model lists): normalized, then fully scanned. */
  redactModel(model: string): string {
    const name = normalizeModel(model);
    const dets = this.scanner.detect(name, { model: true });
    if (dets.length === 0) return name;
    const { accepted } = resolveDetections(dets, placeholderSpans(name, this.trusted));
    const r = applyDetections(name, accepted, this.alloc);
    this.tally(r.applied);
    return r.text;
  }

  async runNer(
    items: Item[],
    ner: NerBackend,
    flags: RiskFlag[],
  ): Promise<{ bytesScanned: number; skippedBytes: number }> {
    const budget = this.opts.maxNerBytes ?? DEFAULT_MAX_NER_BYTES;
    const threshold = this.opts.nerThreshold ?? 0.85;
    const jobs: { item: number; offset: number; text: string; bytes: number }[] = [];
    let used = 0;
    let skipped = 0;
    const consider = (item: number, offset: number, text: string) => {
      if (!/[A-Za-z]{2}/.test(text)) return;
      const bytes = utf8Length(text);
      if (used + bytes > budget) {
        skipped += bytes;
        return;
      }
      used += bytes;
      jobs.push({ item, offset, text, bytes });
    };
    items.forEach((it, i) => {
      if (it.replaceWith === undefined && NATURAL_FIELDS.has(it.ctx.field))
        consider(i, 0, it.value);
    });
    items.forEach((it, i) => {
      if (it.replaceWith !== undefined) return;
      if (it.ctx.field !== "tool_result" && it.ctx.field !== "tool_args") return;
      if (it.ctx.numeric || it.value.length < 20) return;
      for (const span of commentSpans(it.value))
        consider(i, span.start, it.value.slice(span.start, span.end));
    });
    // Whatever budget is left goes to prose in tool output (§R16). Text that doesn't fit isn't
    // counted as skipped: tool output was never promised to NER.
    let full = false;
    items.forEach((it, i) => {
      if (full || it.replaceWith !== undefined || it.ctx.field !== "tool_result") return;
      if (it.value.length < 20) return;
      for (const span of proseSpans(it.value)) {
        const text = it.value.slice(span.start, span.end);
        const bytes = utf8Length(text);
        if (used + bytes > budget) {
          full = true;
          return;
        }
        used += bytes;
        jobs.push({ item: i, offset: span.start, text, bytes });
      }
    });
    const batches: (typeof jobs)[] = [];
    let cur: typeof jobs = [];
    let curBytes = 0;
    for (const j of jobs) {
      if (cur.length && (cur.length >= NER_BATCH_TEXTS || curBytes + j.bytes > NER_BATCH_BYTES)) {
        batches.push(cur);
        cur = [];
        curBytes = 0;
      }
      cur.push(j);
      curBytes += j.bytes;
    }
    if (cur.length) batches.push(cur);
    try {
      for (const batch of batches) {
        const results = await ner.detect(batch.map((j) => j.text));
        batch.forEach((job, k) => {
          for (const e of results[k] ?? []) {
            const d = entityToDetection(job.text, e, { threshold, hints: this.hints });
            if (!d) continue;
            this.nerEntities++;
            if (d.category === "person") this.nerPersons++;
            items[job.item]!.dets.push({
              ...d,
              start: d.start + job.offset,
              end: d.end + job.offset,
            });
          }
        });
      }
    } catch (e) {
      flags.push({
        code: "ner_failed",
        severity: "high",
        message: `NER failed and was skipped: ${(e as Error).message}`.slice(0, 200),
      });
    }
    return { bytesScanned: used, skippedBytes: skipped };
  }
}

/**
 * Free-form session metadata that is only kept in its expected shape: `agent_version` must
 * look like a version and image media types like `image/png`; anything else becomes null.
 * Model ids lose their account parts (`normalizeModel`). (Kept values are still scanned like
 * any other string.)
 */
function sanitizeMetadata(trace: Trace): Trace {
  const mapMessages = (messages: Message[]): Message[] =>
    messages.map((m) => {
      let out = m;
      if (out.role === "assistant" && out.model !== null && normalizeModel(out.model) !== out.model)
        out = { ...out, model: normalizeModel(out.model) };
      if (out.content.some((p) => p.type === "image"))
        out = {
          ...out,
          content: out.content.map((p) =>
            p.type === "image" ? { ...p, mime: cleanImageMime(p.mime) } : p,
          ),
        } as Message;
      return out;
    });
  const mapSubs = (subs: Subagent[]): Subagent[] =>
    subs.map((s) => ({
      ...s,
      models: s.models.map(normalizeModel),
      messages: mapMessages(s.messages),
      subagents: mapSubs(s.subagents),
    }));
  return {
    ...trace,
    source: { ...trace.source, agent_version: cleanAgentVersion(trace.source.agent_version) },
    models: trace.models.map(normalizeModel),
    messages: mapMessages(trace.messages),
    subagents: mapSubs(trace.subagents),
  };
}

/** Re-keys tool-call and subagent ids and redacts tool names and subagent model lists. */
function rekeyMetadata(trace: Trace, r: Redactor): Trace {
  const callIds = new Map<string, string>();
  const callId = (id: string) => {
    let v = callIds.get(id);
    if (v === undefined) {
      v = `call_${callIds.size + 1}`;
      callIds.set(id, v);
    }
    return v;
  };
  let agentN = 0;
  const mapMessages = (messages: Message[]): Message[] =>
    messages.map((m): Message => {
      if (m.role === "assistant") {
        return {
          ...m,
          content: m.content.map((p) =>
            p.type === "tool_call" ? { ...p, id: callId(p.id), name: r.redactToolName(p.name) } : p,
          ),
        };
      }
      if (m.role === "tool")
        return { ...m, tool_call_id: callId(m.tool_call_id), name: r.redactToolName(m.name) };
      return m;
    });
  const mapSubs = (subs: Subagent[]): Subagent[] =>
    subs.map((s) => ({
      ...s,
      id: `agent_${++agentN}`,
      parent_tool_call_id: s.parent_tool_call_id === null ? null : callId(s.parent_tool_call_id),
      models: s.models.map((x) => r.redactModel(x)),
      messages: mapMessages(s.messages),
      subagents: mapSubs(s.subagents),
    }));
  const messages = mapMessages(trace.messages);
  const subagents = mapSubs(trace.subagents);
  return { ...trace, messages, subagents, models: trace.models.map((x) => r.redactModel(x)) };
}

/** Detection for the server part of an MCP tool name whose server isn't public, or null. */
function privateMcpServer(name: string): Detection | null {
  const span = mcpServerSpan(name);
  if (!span) return null;
  const server = name.slice(span.start, span.end);
  if (isPublicMcpServer(server)) return null;
  return {
    ...span,
    label: "MCP_SERVER",
    category: "identity",
    rule: "mcp-server-name",
    confidence: "high",
    key: server.toLowerCase(),
    priority: PRIORITY.pathRoot,
  };
}

/** Calls `fn` with every tool name in the trace (tool calls and tool results, subagents too). */
function forEachToolName(trace: Trace, fn: (name: string) => void): void {
  const visit = (messages: Message[], subs: Subagent[]) => {
    for (const m of messages) {
      if (m.role === "assistant") for (const p of m.content) if (p.type === "tool_call") fn(p.name);
      if (m.role === "tool") fn(m.name);
    }
    for (const s of subs) visit(s.messages, s.subagents);
  };
  visit(trace.messages, trace.subagents);
}

/**
 * Registers every private MCP server name as a trace-wide term with the tool name's placeholder
 * (docs/plans/PRODUCTION_READINESS_PLAN.md §R17), so `megabank-internal` doesn't survive in
 * arguments, results or replies and give the placeholder away. Medium confidence: the tool name
 * itself is still verified (R7); a path rewrite that happens to contain the name never blocks.
 */
function registerMcpServers(trace: Trace, r: Redactor): void {
  const seen = new Set<string>();
  forEachToolName(trace, (name) => {
    const mcp = privateMcpServer(name);
    if (!mcp || seen.has(mcp.key!)) return;
    seen.add(mcp.key!);
    for (const v of privateServerTerms(name.slice(mcp.start, mcp.end)))
      r.traceTerms.add(
        v,
        {
          label: mcp.label,
          category: mcp.category,
          rule: "mcp-server-name-text",
          key: mcp.key!,
          confidence: "medium",
          priority: PRIORITY.hint,
        },
        true,
      );
  });
}

/**
 * Hints with the Windows home folders a WSL session reached (`/mnt/c/Users/<x>/…`) added as
 * home directories, when the uploader's own home is a Linux one
 * (docs/plans/PRODUCTION_READINESS_PLAN.md §R18). The Windows user is the same person, so its
 * name is then redacted everywhere and checked before upload like any identity hint.
 */
function withWslHomes(trace: Trace, opts: RedactOptions): RedactOptions {
  const h = opts.hints;
  if (!h.homeDirs.some((d) => /^\/(?:home\/[^/]+|root)\/?$/.test(d.trim()))) return opts;
  const found = new Set<string>();
  forEachTraceString(trace, (v) => wslWindowsHomes(v, found));
  const known = new Set(h.homeDirs.map((d) => d.trim().replace(/\/+$/, "").toLowerCase()));
  const extra = [...found].filter((d) => !known.has(d.toLowerCase())).slice(0, 4);
  if (extra.length === 0) return opts;
  return { ...opts, hints: { ...h, homeDirs: [...h.homeDirs, ...extra] } };
}

/**
 * Argument path for a finding: keys can be the leaked value itself, so any segment that isn't
 * a plain word (`file_path`, `edits[0]`) is masked like a preview.
 */
function safeArgPath(path: string): string {
  return path
    .split(".")
    .map((seg) => {
      const idx = /(?:\[\d+\])*$/.exec(seg)?.[0] ?? "";
      const base = seg.slice(0, seg.length - idx.length);
      return (/^[A-Za-z_]{1,32}$/.test(base) ? base : maskValue(base)) + idx;
    })
    .join(".");
}

function verify(trace: Trace, r: Redactor): VerificationFinding[] {
  const findings: VerificationFinding[] = [];
  const check = (value: string, scan: ScanContext, field: string) => {
    const { accepted } = r.scanner.scan(value, scan, r.trusted);
    for (const d of accepted) {
      if (!isBlocking(d)) continue;
      const original = value.slice(d.start, d.end);
      if (d.rewrite !== undefined && d.rewrite === original) continue;
      if (findings.length < 200)
        findings.push({ category: d.category, rule: d.rule, field, preview: maskValue(original) });
    }
  };
  forEachTraceString(trace, (value, ctx) => {
    const call = ctx.toolCall;
    const scan: ScanContext = {
      hintsOnly: HINTS_ONLY_FIELDS.has(ctx.field),
      model: ctx.field === "model",
    };
    if (call && (ctx.field === "tool_result" || ctx.field === "tool_args"))
      scan.gitContext = GIT_CMD_RE.test(` ${commandText(call)}`);
    if (ctx.numeric) Object.assign(scan, numericScan(ctx));
    const where = ctx.argPath ? `${ctx.field}.${safeArgPath(ctx.argPath)}` : ctx.field;
    check(value, scan, ctx.argKey ? `${where} (key)` : where);
  });
  const checkTool = (name: string) => {
    check(name, { hintsOnly: true }, "tool_name");
    const mcp = privateMcpServer(name);
    if (mcp && placeholderSpans(name, r.trusted).every(([a, b]) => b <= mcp.start || a >= mcp.end))
      if (findings.length < 200)
        findings.push({
          category: mcp.category,
          rule: mcp.rule,
          field: "tool_name",
          preview: maskValue(name.slice(mcp.start, mcp.end)),
        });
  };
  const names = (messages: Message[], subs: Subagent[]) => {
    for (const m of messages) {
      if (m.role === "assistant")
        for (const p of m.content) if (p.type === "tool_call") checkTool(p.name);
      if (m.role === "tool") checkTool(m.name);
    }
    for (const s of subs) {
      for (const x of s.models) check(x, { model: true }, "subagent_model");
      names(s.messages, s.subagents);
    }
  };
  names(trace.messages, trace.subagents);
  for (const x of trace.models) check(x, { model: true }, "models");
  // Independent of the scanner above: identity literals and home paths anywhere in the trace.
  for (const f of literalCheck(trace, r.opts.hints, r.trusted))
    if (findings.length < 200) findings.push(f);
  return findings;
}

function riskFlags(
  r: Redactor,
  opts: RedactOptions,
  truncated: number,
  nerStats: { skippedBytes: number },
  verification: VerificationFinding[],
  extra: RiskFlag[],
): RiskFlag[] {
  const flags: RiskFlag[] = [...extra];
  if (r.sensitiveKinds.size) {
    const kinds = [...r.sensitiveKinds].slice(0, 8).map((k) => placeholderKind(k));
    flags.push({
      code: "read_sensitive_file",
      severity: "high",
      message: `Output of sensitive files/commands was removed: ${kinds.join(", ")}`,
    });
  }
  const secrets = (r.counts.secret ?? 0) + (r.counts.url_secret ?? 0);
  if (secrets >= 10)
    flags.push({
      code: "many_secrets",
      severity: "high",
      message: `${secrets} secrets were redacted`,
    });
  else if (secrets > 0)
    flags.push({
      code: "secrets_found",
      severity: "warn",
      message: `${secrets} secret${secrets === 1 ? "" : "s"} redacted`,
    });
  const pk = [...r.rulesApplied.entries()]
    .filter(([k]) => /private-key|pem|putty|pkcs|ssh-key/.test(k))
    .reduce((n, [, v]) => n + v, 0);
  if (pk)
    flags.push({
      code: "private_key",
      severity: "high",
      message: `${pk} private key block${pk === 1 ? "" : "s"} redacted`,
    });
  const ent = r.rulesApplied.get("entropy-keyword") ?? 0;
  if (ent)
    flags.push({
      code: "high_entropy_near_keyword",
      severity: "warn",
      message: `${ent} high-entropy value${ent === 1 ? "" : "s"} near a secret keyword (e.g. "token") redacted`,
    });
  if (r.nerPersons)
    flags.push({
      code: "ner_persons",
      severity: "warn",
      message: `NER found ${r.nerPersons} person name${r.nerPersons === 1 ? "" : "s"}`,
    });
  if (!opts.ner && opts.nerOptOut)
    flags.push({
      code: "ner_disabled",
      severity: "info",
      message: "NER did not run; names of people/organizations may remain",
    });
  else if (!opts.ner)
    flags.push({
      code: "ner_not_run",
      severity: "high",
      message:
        "Name detection (NER) did not run (its model is missing or could not load); names of people/organizations may remain",
    });
  if (nerStats.skippedBytes > 0)
    flags.push({
      code: "ner_budget_exceeded",
      // High: publishing it needs the user's say-so (docs/plans/PRODUCTION_READINESS_PLAN.md §R20).
      severity: "high",
      message: `${nerStats.skippedBytes.toLocaleString("en-US")} bytes of text exceeded the NER budget; names of people/organizations there may remain`,
    });
  const h = opts.hints;
  if (
    opts.mode === "client" &&
    h.usernames.length === 0 &&
    h.homeDirs.length === 0 &&
    !h.projectRoot
  ) {
    flags.push({
      code: "identity_hints_missing",
      severity: "warn",
      message: "No identity hints were provided; usernames and paths may be missed",
    });
  }
  if (r.counts.custom)
    flags.push({
      code: "deny_terms",
      severity: "info",
      message: `${r.counts.custom} denylisted term${r.counts.custom === 1 ? "" : "s"} redacted`,
    });
  if (truncated)
    flags.push({
      code: "tool_results_truncated",
      severity: "info",
      message: `${truncated} oversized tool result${truncated === 1 ? " was" : "s were"} truncated`,
    });
  if (verification.length)
    flags.push({
      code: "verification_failed",
      severity: "high",
      message: `${verification.length} possible leak${verification.length === 1 ? "" : "s"} remain after redaction; upload blocked`,
    });
  return flags;
}

/**
 * A title cut to `max` characters at a word boundary that never ends inside a placeholder
 * (`[REDACTED_EMAIL_1]` is kept whole or dropped).
 */
function cutTitle(line: string, max: number): string {
  const t = truncateTitle(line, max);
  if (t === line) return t;
  const kept = t.length - 1;
  for (const m of line.matchAll(PLACEHOLDER_SPAN_RE))
    if (m.index < kept && m.index + m[0].length > kept)
      return `${line.slice(0, m.index).trimEnd()}…`;
  return t;
}

/** The title `deriveTitle` would give, built from (redacted) messages with `cutTitle`. */
function titleFrom(messages: Message[]): string {
  return cutTitle(deriveTitle(messages, Number.POSITIVE_INFINITY), DERIVED_TITLE_MAX);
}

const TRAILING_TOKEN_RE = /[\p{L}\p{N}_+/=.@%:-]+$/u;

/**
 * Titles and redaction (docs/plans/PRODUCTION_READINESS_PLAN.md §R19). A title cut before
 * redaction can end in part of a secret (`ghp_Ab3d…`) that no rule matches any more.
 * - Derived from the first prompt: rebuilt from the redacted messages after pass 2 (returns
 *   `rebuild`), so it carries the prompt's placeholders.
 * - Set by the agent: `buildTrace` now cuts it between words, so every token in it is whole and
 *   scanned. A title cut mid-token by an older parser (300 characters, or a derived-length
 *   title ending in "…" that no longer matches its prompt) loses its last, partial token.
 */
function prepareTitle(trace: Trace): { trace: Trace; rebuild: boolean } {
  const title = trace.title;
  if (title === deriveTitle(trace.messages) || title === titleFrom(trace.messages))
    return { trace: { ...trace, title: "" }, rebuild: true };
  const legacyCut =
    (title.length === TITLE_MAX && !title.endsWith("…")) ||
    (title.length === DERIVED_TITLE_MAX && title.endsWith("…"));
  if (!legacyCut) return { trace, rebuild: false };
  const body = title.endsWith("…") ? title.slice(0, -1) : title;
  const cut = body.replace(TRAILING_TOKEN_RE, "").trimEnd();
  return { trace: { ...trace, title: `${cut}…` }, rebuild: false };
}

/**
 * Runs the verification detectors over a trace without changing it. Returns findings that
 * would block publication (masked previews only).
 */
export function verifyTrace(
  trace: Trace,
  opts: Pick<RedactOptions, "hints" | "keepProjectName">,
): VerificationFinding[] {
  const r = new Redactor({ ...opts, mode: "server" });
  r.trustPriorPass(trace);
  return verify(trace, r);
}

/**
 * Risk flag as stored in the trace. Error details (`ner_failed`) can contain local paths,
 * so only the fixed part of that message leaves the machine.
 */
function uploadableFlag(f: RiskFlag): RiskFlag {
  const message = f.code === "ner_failed" ? "NER failed and was skipped" : f.message;
  return { code: f.code, severity: f.severity, message };
}

export async function redactTrace(input: Trace, given: RedactOptions): Promise<RedactResult> {
  const maxBytes = given.maxToolResultBytes ?? DEFAULT_MAX_TOOL_RESULT_BYTES;
  const truncatedTrace = truncateToolResults(input, maxBytes);
  let truncated = 0;
  {
    const before: string[] = [];
    forEachTraceString(input, (v, c) => {
      if (c.field === "tool_result") before.push(v);
    });
    let i = 0;
    forEachTraceString(truncatedTrace, (v, c) => {
      if (c.field === "tool_result" && before[i++] !== v) truncated++;
    });
  }
  const titled = prepareTitle(refreshDerived(sanitizeMetadata(truncatedTrace)));
  let trace = titled.trace;
  const opts = withWslHomes(trace, given);
  const r = new Redactor(opts);
  r.trustPriorPass(trace);
  registerMcpServers(trace, r);
  const extraFlags: RiskFlag[] = [];

  // Pass 1: classify and detect on every string (same traversal order as pass 2).
  const items: Item[] = [];
  forEachTraceString(trace, (value, ctx) => {
    r.alloc.seed(value);
    if (value.length >= 40)
      for (const m of value.matchAll(LONG_SHA_RE)) r.alloc.registerLongSha(m[0]);
    items.push(r.prepare(value, ctx));
  });
  if (r.traceTerms.size) for (const item of items) r.addTraceTerms(item);

  let nerStats = { bytesScanned: 0, skippedBytes: 0 };
  if (opts.ner) nerStats = await r.runNer(items, opts.ner, extraFlags);

  // Pass 2: apply.
  let idx = 0;
  trace = mapTraceStrings(trace, (value, ctx) => {
    let item = items[idx++];
    if (!item || item.value !== value || item.ctx.field !== ctx.field) {
      item = r.prepare(value, ctx);
      r.addTraceTerms(item);
    }
    return r.apply(item, value);
  });

  trace = refreshDerived(rekeyMetadata(trace, r));
  if (titled.rebuild) trace = { ...trace, title: titleFrom(trace.messages) };
  const verification = verify(trace, r);
  const flags = riskFlags(r, opts, truncated, nerStats, verification, extraFlags);
  const shapes = mergeShapes(input.redaction?.shapes, r.alloc.shapes, placeholdersIn(trace));
  const report: RedactionReport = {
    redactorVersion: REDACTOR_VERSION,
    mode: opts.mode,
    counts: { ...r.counts },
    riskFlags: flags,
    verification: { passed: verification.length === 0, findings: verification },
    ner: {
      backend: opts.ner?.name ?? null,
      bytesScanned: nerStats.bytesScanned,
      skippedBytes: nerStats.skippedBytes,
    },
    ...(shapes ? { shapes } : {}),
  };
  const prior = input.redaction;
  trace = {
    ...trace,
    redaction: {
      redactor_version: REDACTOR_VERSION,
      counts: mergeCounts(prior?.counts, r.counts),
      passes: [...(prior?.passes ?? []), `${REDACTOR_VERSION} (${opts.mode})`],
      // Uploaded with the trace: the server shows these on the draft page as-is.
      risk_flags: flags.map(uploadableFlag),
      ...(shapes ? { shapes } : {}),
    },
  };
  return { trace, report, blocked: verification.length > 0 };
}
