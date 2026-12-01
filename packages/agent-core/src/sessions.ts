/**
 * Session tree roots for request signing. The gateway records usage per `x-tc-session` key, and
 * credit for a published trace is verified against the gateway's totals for the trace's ROOT
 * session (the traces CLI uploads a root with all its subagent sessions as one trace, keyed by the
 * root's id). So every request of a tree, subagents included, is signed with the root's id.
 */
import type { AgentLogger } from "./types.js";
import { errorMessage, silentLogger } from "./util.js";

/** Deeper parent chains are treated as damaged data (upstream caps subagent nesting far below). */
export const MAX_SESSION_DEPTH = 64;
const DEFAULT_MAX_ENTRIES = 10_000;

export interface SessionRootsOptions {
  /** The session's parent id, or null for a root session. Rejects when the session can't be read. */
  parentOf(sessionId: string): Promise<string | null>;
  logger?: AgentLogger;
  /** Cached mappings kept (oldest dropped first). Default 10,000. */
  maxEntries?: number;
}

/**
 * Resolves sessions to their roots by walking parent links. A session's parent never changes, so
 * resolved mappings are cached for every session on the walk. A walk that can't finish (a parent
 * can't be read, a cycle, an implausibly deep chain) answers the furthest session it reached and
 * isn't cached, so a later request tries again.
 */
export class SessionRoots {
  readonly #roots = new Map<string, string>();
  readonly #pending = new Map<string, Promise<string>>();
  readonly #logger: AgentLogger;
  readonly #maxEntries: number;

  constructor(private readonly opts: SessionRootsOptions) {
    this.#logger = opts.logger ?? silentLogger;
    this.#maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
  }

  /** The root session id of `sessionId`'s tree (itself for a root session). */
  root(sessionId: string): Promise<string> {
    const known = this.#roots.get(sessionId);
    if (known !== undefined) return Promise.resolve(known);
    let pending = this.#pending.get(sessionId);
    if (!pending) {
      pending = this.#resolve(sessionId).finally(() => this.#pending.delete(sessionId));
      this.#pending.set(sessionId, pending);
    }
    return pending;
  }

  async #resolve(sessionId: string): Promise<string> {
    const walked = [sessionId];
    let current = sessionId;
    while (true) {
      const known = this.#roots.get(current);
      if (known !== undefined) return this.#remember(walked, known);
      let parent: string | null;
      try {
        parent = await this.opts.parentOf(current);
      } catch (err) {
        this.#logger.warn(
          "could not read a session's parent; signing with the furthest session reached",
          {
            sessionId,
            reached: current,
            error: errorMessage(err),
          },
        );
        return current;
      }
      if (!parent) return this.#remember(walked, current);
      if (walked.includes(parent) || walked.length >= MAX_SESSION_DEPTH) {
        this.#logger.warn(
          "a session's parent chain loops or is too deep; signing with the furthest session reached",
          {
            sessionId,
            reached: current,
            depth: walked.length,
          },
        );
        return current;
      }
      walked.push(parent);
      current = parent;
    }
  }

  #remember(sessions: string[], root: string): string {
    for (const id of sessions) {
      this.#roots.delete(id);
      this.#roots.set(id, root);
    }
    while (this.#roots.size > this.#maxEntries) {
      const oldest = this.#roots.keys().next().value;
      if (oldest === undefined) break;
      this.#roots.delete(oldest);
    }
    return root;
  }
}
