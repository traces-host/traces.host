import { realpath, stat } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { AgentId } from "@traces-host/format";
import {
  type DiscoverOptions,
  discoverSessions,
  type SessionRef,
  type SessionSummary,
  summarizeSession,
} from "@traces-host/parsers";
import { TracesError } from "../api/errors.js";
import { readJsonFile, writeFileAtomic } from "../util/fs.js";
import { oneLine } from "../util/text.js";
import type { DisplayRedactor } from "./display.js";
import {
  type LocalState,
  type SessionUploadState,
  sourceKeyHash,
  uploadStateFor,
} from "./state.js";

/** Sessions modified this recently are shown as "active now". */
export const ACTIVE_WINDOW_MS = 2 * 60_000;

export type SessionState = SessionUploadState | "active";

export interface DisplaySummary {
  /** Display-redacted first prompt. */
  title: string;
  /** Display-redacted project basename. */
  project: string;
  startedAt: string | null;
  updatedAt: string | null;
  messageCount: number;
  model: string | null;
  totalTokens: number | null;
}

export function sessionKey(ref: Pick<SessionRef, "agent" | "sessionId">): string {
  return `${ref.agent}:${ref.sessionId}`;
}

export function sessionState(ref: SessionRef, state: LocalState, now = Date.now()): SessionState {
  if (now - ref.mtimeMs < ACTIVE_WINDOW_MS) return "active";
  return uploadStateFor(state.uploads[sourceKeyHash(ref.agent, ref.sessionId)], ref);
}

export async function discover(
  opts: DiscoverOptions & { agent?: AgentId | AgentId[] } = {},
): Promise<SessionRef[]> {
  const agents = opts.agent ? (Array.isArray(opts.agent) ? opts.agent : [opts.agent]) : opts.agents;
  return discoverSessions({ ...opts, agents });
}

export function toDisplaySummary(s: SessionSummary, redactor: DisplayRedactor): DisplaySummary {
  const project = s.ref.projectPath;
  return {
    title: oneLine(redactor.text(s.title, project)).slice(0, 300) || "(untitled)",
    project: redactor.project(project),
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    messageCount: s.messageCount,
    model: s.model,
    totalTokens: s.totalTokens,
  };
}

interface CacheFile {
  version: 1;
  /** DisplayRedactor key: entries are invalidated when hints/denylist change. */
  redactorKey: string;
  entries: Record<string, DisplaySummary>;
}

const MAX_CACHE_ENTRIES = 20_000;

/**
 * Display summaries cached in ~/.cache/traces/summaries.json keyed by session + path + mtime +
 * size. Only already display-redacted values are stored.
 */
export class SummaryCache {
  #entries = new Map<string, DisplaySummary>();
  #loaded = false;
  #dirty = false;
  #flushTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly path: string | null,
    readonly redactor: DisplayRedactor,
  ) {}

  static keyFor(ref: SessionRef): string {
    return [ref.agent, ref.sessionId, ref.path, Math.trunc(ref.mtimeMs), ref.sizeBytes].join(
      "\u0000",
    );
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.path) return;
    const file = await readJsonFile<CacheFile>(this.path).catch(() => null);
    if (file?.version === 1 && file.redactorKey === this.redactor.key && file.entries) {
      for (const [k, v] of Object.entries(file.entries)) this.#entries.set(k, v);
    }
  }

  get(ref: SessionRef): DisplaySummary | undefined {
    return this.#entries.get(SummaryCache.keyFor(ref));
  }

  set(ref: SessionRef, s: DisplaySummary): void {
    this.#entries.set(SummaryCache.keyFor(ref), s);
    this.#dirty = true;
    this.#scheduleFlush();
  }

  async summarize(ref: SessionRef, summarize = summarizeSession): Promise<DisplaySummary> {
    await this.load();
    const hit = this.get(ref);
    if (hit) return hit;
    const s = toDisplaySummary(await summarize(ref), this.redactor);
    this.set(ref, s);
    return s;
  }

  #scheduleFlush(): void {
    if (this.#flushTimer || !this.path) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      void this.flush();
    }, 1500);
    this.#flushTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (!this.#dirty || !this.path) return;
    this.#dirty = false;
    let entries = [...this.#entries];
    if (entries.length > MAX_CACHE_ENTRIES) entries = entries.slice(-MAX_CACHE_ENTRIES);
    const file: CacheFile = {
      version: 1,
      redactorKey: this.redactor.key,
      entries: Object.fromEntries(entries),
    };
    await writeFileAtomic(this.path, JSON.stringify(file), { mode: 0o600, dirMode: 0o700 }).catch(
      () => {},
    );
  }
}

export interface ResolveDeps {
  cwd?: string;
  /** Returns the canonical path of an existing file, or null when it doesn't exist. */
  realpath?: (p: string) => Promise<string | null>;
}

async function defaultRealpath(p: string): Promise<string | null> {
  try {
    await stat(p);
    return await realpath(p);
  } catch {
    return null;
  }
}

function describe(refs: SessionRef[]): string {
  return refs
    .slice(0, 5)
    .map((r) => `  ${r.agent}:${r.sessionId}`)
    .join("\n");
}

/**
 * Resolves a session identifier: `agent:sessionId`, a sessionId, a unique sessionId prefix,
 * or a path to the session file.
 */
export async function resolveSession(
  input: string,
  refs: SessionRef[],
  deps: ResolveDeps = {},
): Promise<SessionRef> {
  const id = input.trim();
  if (!id) throw new TracesError("Empty session identifier.");

  // agent:sessionId
  const colon = id.indexOf(":");
  if (colon > 0) {
    const agent = id.slice(0, colon);
    const rest = id.slice(colon + 1).toLowerCase();
    const scoped = refs.filter((r) => r.agent === agent);
    if (scoped.length > 0) {
      const exact = scoped.filter((r) => r.sessionId.toLowerCase() === rest);
      if (exact.length === 1) return exact[0]!;
      const pref = scoped.filter((r) => r.sessionId.toLowerCase().startsWith(rest));
      if (pref.length === 1) return pref[0]!;
      if (pref.length > 1)
        throw new TracesError(`"${input}" matches ${pref.length} sessions:\n${describe(pref)}`);
    }
  }

  const lower = id.toLowerCase();
  const exact = refs.filter((r) => r.sessionId.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    throw new TracesError(
      `"${input}" exists for several agents; use agent:id, e.g.\n${describe(exact)}`,
    );
  }

  // A path to a session file (checked before prefixes so "./x" style input works).
  const looksLikePath = /[\\/]/.test(id) || /\.(jsonl?|zst|db)$/i.test(id);
  if (looksLikePath) {
    const rp = deps.realpath ?? defaultRealpath;
    const target = await rp(resolvePath(deps.cwd ?? process.cwd(), id));
    if (target) {
      const matches: SessionRef[] = [];
      for (const r of refs) {
        if (r.path === target || (await rp(r.path)) === target) matches.push(r);
      }
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        throw new TracesError(
          `${input} holds ${matches.length} sessions; pass a session id instead:\n${describe(matches)}`,
        );
      }
      throw new TracesError(
        `${input} is not a session file that traces can read (see \`traces list\`).`,
      );
    }
  }

  if (lower.length >= 4) {
    const pref = refs.filter((r) => r.sessionId.toLowerCase().startsWith(lower));
    if (pref.length === 1) return pref[0]!;
    if (pref.length > 1) {
      throw new TracesError(
        `"${input}" is ambiguous (${pref.length} sessions); use a longer prefix:\n${describe(pref)}`,
      );
    }
  } else if (!looksLikePath) {
    throw new TracesError(`"${input}" is too short; use at least 4 characters of the session id.`);
  }
  throw new TracesError(
    `No session matches "${input}". Run \`traces list\` to see local sessions.`,
  );
}
