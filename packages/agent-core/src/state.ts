/**
 * `<stateDir>/traces-sync.json` (mode 0600): per-session sync state that survives restarts, the
 * NER download refusals and the last known traces.host username. Read synchronously once at
 * startup (it's small) so status() works immediately; writes are atomic, serialized and coalesced.
 */
import { readFileSync } from "node:fs";
import { NER_MODEL_CHOICES, type NerModelChoice } from "./config.js";
import type { AgentLogger, SyncSessionStatus, SyncState } from "./types.js";
import { isRecord, writeFileAtomic } from "./util.js";

export const STATE_FILE = "traces-sync.json";

export type RiskFlag = SyncSessionStatus["riskFlags"][number];

export interface PersistedSession {
  /** sha256("traces-code:" + sessionId): the trace's sourceKeyHash and the gateway session. */
  sessionKey: string | null;
  traceId: string | null;
  /** Unredacted source hash of the last upload (unchanged → no upload). */
  lastSourceSha256: string | null;
  /** ISO time of the last successful upload. */
  lastSyncedAt: string | null;
  state: SyncState;
  lastError: string | null;
  nextAttemptAt: string | null;
  /** Consecutive transient failures (drives the backoff). */
  attempts: number;
  riskFlags: RiskFlag[];
}

export interface PersistedState {
  version: 1;
  sessions: Record<string, PersistedSession>;
  /** NER models whose download the user declined; not offered again. */
  nerDeclined: NerModelChoice[];
  githubUsername: string | null;
}

const SYNC_STATES: readonly SyncState[] = [
  "idle",
  "scheduled",
  "syncing",
  "synced",
  "blocked",
  "retrying",
  "detached",
  "signed_out",
];

export function emptySession(): PersistedSession {
  return {
    sessionKey: null,
    traceId: null,
    lastSourceSha256: null,
    lastSyncedAt: null,
    state: "idle",
    lastError: null,
    nextAttemptAt: null,
    attempts: 0,
    riskFlags: [],
  };
}

const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);

function parseFlags(v: unknown): RiskFlag[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (f): f is RiskFlag =>
      isRecord(f) &&
      typeof f.code === "string" &&
      typeof f.message === "string" &&
      (f.severity === "info" || f.severity === "warn" || f.severity === "high"),
  );
}

function parseSession(v: unknown): PersistedSession | null {
  if (!isRecord(v)) return null;
  if (!SYNC_STATES.includes(v.state as SyncState)) return null;
  return {
    sessionKey: optStr(v.sessionKey),
    traceId: optStr(v.traceId),
    lastSourceSha256: optStr(v.lastSourceSha256),
    lastSyncedAt: optStr(v.lastSyncedAt),
    state: v.state as SyncState,
    lastError: optStr(v.lastError),
    nextAttemptAt: optStr(v.nextAttemptAt),
    attempts: typeof v.attempts === "number" && v.attempts >= 0 ? Math.floor(v.attempts) : 0,
    riskFlags: parseFlags(v.riskFlags),
  };
}

/** Lenient: unknown or malformed entries are dropped rather than failing startup. */
export function parseState(raw: unknown): PersistedState {
  const out: PersistedState = { version: 1, sessions: {}, nerDeclined: [], githubUsername: null };
  if (!isRecord(raw)) return out;
  if (isRecord(raw.sessions))
    for (const [id, v] of Object.entries(raw.sessions)) {
      const s = parseSession(v);
      if (s) out.sessions[id] = s;
    }
  if (Array.isArray(raw.nerDeclined))
    out.nerDeclined = raw.nerDeclined.filter((m): m is NerModelChoice =>
      (NER_MODEL_CHOICES as readonly unknown[]).includes(m),
    );
  out.githubUsername = optStr(raw.githubUsername);
  return out;
}

export class SyncStateStore {
  #state: PersistedState;
  #dirty = false;
  #writing: Promise<void> | null = null;

  private constructor(
    readonly path: string,
    state: PersistedState,
    private readonly logger: AgentLogger,
  ) {
    this.#state = state;
  }

  static load(path: string, logger: AgentLogger): SyncStateStore {
    let raw: unknown = null;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT")
        logger.warn("sync state unreadable; starting fresh", { path, error: String(err) });
    }
    return new SyncStateStore(path, parseState(raw), logger);
  }

  get(sessionId: string): PersistedSession | null {
    return this.#state.sessions[sessionId] ?? null;
  }

  entries(): [string, PersistedSession][] {
    return Object.entries(this.#state.sessions);
  }

  set(sessionId: string, session: PersistedSession): void {
    this.#state.sessions[sessionId] = session;
    this.save();
  }

  isNerDeclined(choice: NerModelChoice): boolean {
    return this.#state.nerDeclined.includes(choice);
  }

  recordNerDeclined(choice: NerModelChoice): void {
    if (this.isNerDeclined(choice)) return;
    this.#state.nerDeclined.push(choice);
    this.save();
  }

  get githubUsername(): string | null {
    return this.#state.githubUsername;
  }

  setGithubUsername(username: string | null): void {
    if (this.#state.githubUsername === username) return;
    this.#state.githubUsername = username;
    this.save();
  }

  /** Schedules a write of the current state (coalesced with any write already pending). */
  save(): void {
    this.#dirty = true;
    if (this.#writing) return;
    this.#writing = (async () => {
      try {
        while (this.#dirty) {
          this.#dirty = false;
          const text = `${JSON.stringify(this.#state, null, 2)}\n`;
          try {
            await writeFileAtomic(this.path, text, { mode: 0o600, dirMode: 0o700 });
          } catch (err) {
            this.logger.error("could not write sync state", {
              path: this.path,
              error: String(err),
            });
          }
        }
      } finally {
        this.#writing = null;
      }
    })();
  }

  /** Resolves once everything saved so far is on disk. */
  async flush(): Promise<void> {
    while (this.#writing) await this.#writing;
  }
}
