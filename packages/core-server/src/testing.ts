/**
 * In-memory test harness (PGlite + MemoryBlobStore + MemoryJobQueue + mocked manual redaction).
 * Exported as `@traces-host/core-server/testing` for apps/web route tests.
 * Requires `@electric-sql/pglite` as a (dev) dependency of the consumer.
 */
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { buildTrace, type Message, mapTraceStrings, type Trace } from "@traces-host/format";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { ManualClock } from "./clock.js";
import { serviceConfig } from "./config.js";
import type { RedactDeps, ServiceContext } from "./context.js";
import type { Database } from "./db/client.js";
import { MIGRATIONS_FOLDER } from "./db/migrations.js";
import * as schema from "./db/schema.js";
import { createJobRunner } from "./jobs.js";
import { TERMS_VERSION } from "./legal.js";
import type { Limits } from "./limits.js";
import { silentLogger } from "./logger.js";
import { MemoryJobQueue } from "./queue/memory.js";
import type { MintApiKey } from "./services/device.js";
import { createServices, type Services } from "./services/index.js";
import { blobKeys } from "./storage/blob-store.js";
import { MemoryBlobStore } from "./storage/memory.js";
import { createSecretBox } from "./util/secret-box.js";

let template: Promise<PGlite> | null = null;

/** A migrated PGlite instance, cloned from a per-process template (fast). */
export async function createTestPglite(): Promise<PGlite> {
  template ??= (async () => {
    const pg = await PGlite.create({ extensions: { pg_trgm, unaccent } });
    await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS_FOLDER });
    return pg;
  })();
  const t = await template;
  return (await t.clone()) as PGlite;
}

/**
 * Makes PGlite reject `Date` query parameters, as production does: drizzle's postgres-js driver
 * replaces postgres.js's timestamp serializers with pass-throughs, so a `Date` that no column
 * encodes (one interpolated into sql``, or compared against a sql`` expression) reaches the wire
 * raw and the query fails. PGlite accepts it, which would hide the bug. Wrap such values with
 * `sqlNow` (services/shared.ts). Transactions run on their own handle, so it is wrapped as well.
 */
export function rejectDateParams(pg: PGlite): PGlite {
  const guard = (target: Pick<PGlite, "query">) => {
    const query = target.query.bind(target);
    target.query = ((sqlText: string, params?: unknown[], options?: unknown) => {
      const i = params?.findIndex((p) => p instanceof Date) ?? -1;
      if (i >= 0) {
        return Promise.reject(
          new TypeError(
            `Query parameter $${i + 1} is a Date, which drizzle's postgres-js driver can't send; ` +
              `wrap it with sqlNow(): ${sqlText}`,
          ),
        );
      }
      return query(sqlText, params, options as Parameters<PGlite["query"]>[2]);
    }) as PGlite["query"];
  };
  guard(pg);
  const transaction = pg.transaction.bind(pg);
  pg.transaction = ((callback: Parameters<PGlite["transaction"]>[0]) =>
    transaction((tx) => {
      guard(tx);
      return callback(tx);
    })) as PGlite["transaction"];
  return pg;
}

/** Deterministic stand-in for @traces-host/redact's manual redaction. */
export function mockRedact(): RedactDeps & { calls: number } {
  const state = {
    calls: 0,
    applyManualRedactions(trace: Trace, strings: string[]) {
      state.calls++;
      let count = 0;
      const out = mapTraceStrings(trace, (v) => {
        let s = v;
        strings.forEach((str, i) => {
          if (str && s.includes(str)) {
            count += s.split(str).length - 1;
            s = s.split(str).join(`[REDACTED_MANUAL_${i + 1}]`);
          }
        });
        return s;
      });
      if (count === 0) return { trace, count };
      // Same contract as the real implementation: the count is recorded on the trace.
      const prior = out.redaction;
      const redaction = {
        redactor_version: prior?.redactor_version ?? "mock",
        passes: prior?.passes ?? [],
        ...prior,
        counts: { ...(prior?.counts ?? {}), manual: (prior?.counts?.manual ?? 0) + count },
      };
      return { trace: { ...out, redaction }, count };
    },
  };
  return state;
}

export interface TestContext {
  ctx: ServiceContext;
  services: Services;
  pg: PGlite;
  db: Database;
  blobs: MemoryBlobStore;
  queue: MemoryJobQueue;
  clock: ManualClock;
  redact: ReturnType<typeof mockRedact>;
  /** Runs every queued job (and jobs they enqueue). */
  drain(): Promise<number>;
  close(): Promise<void>;
}

export async function createTestContext(
  opts: {
    limits?: Partial<Limits>;
    fetch?: typeof fetch;
    now?: string;
    /** Fake API-key minting for the device flow. */
    mintApiKey?: MintApiKey;
  } = {},
): Promise<TestContext> {
  const pg = rejectDateParams(await createTestPglite());
  const db = drizzle(pg, { schema }) as unknown as Database;
  const clock = new ManualClock(opts.now ?? "2026-11-28T12:00:00.000Z");
  const blobs = new MemoryBlobStore(() => clock.now());
  const queue = new MemoryJobQueue();
  const redact = mockRedact();
  const ctx: ServiceContext = {
    db,
    blobs,
    queue,
    clock,
    config: serviceConfig({
      appUrl: "https://traces.test",
      limits: opts.limits,
      // Deterministic test key; production reads SECRETS_ENCRYPTION_KEY.
      secretBox: createSecretBox(Buffer.alloc(32, 7)),
    }),
    redact,
    logger: silentLogger,
    fetch: opts.fetch,
  };
  const services = createServices(ctx, { mintApiKey: opts.mintApiKey });
  const runner = createJobRunner(services);
  return {
    ctx,
    services,
    pg,
    db,
    blobs,
    queue,
    clock,
    redact,
    drain: () =>
      queue.drain({
        "trace.process": (d) => runner["trace.process"](d, { finalAttempt: true }),
        "export.build": (d) => runner["export.build"](d, { finalAttempt: true }),
        "reputation.recompute": (d) => runner["reputation.recompute"](d, { finalAttempt: true }),
        "ranking.hot-refresh": (d) => runner["ranking.hot-refresh"](d, { finalAttempt: true }),
        cleanup: (d) => runner.cleanup(d, { finalAttempt: true }),
        "pricing.recompute": (d) => runner["pricing.recompute"](d, { finalAttempt: true }),
        // github.refresh needs network; tests call users.refreshGithubAge directly.
      }),
    close: () => pg.close(),
  };
}

// ------------------------------------------------------------------ fixtures

export interface TraceFixtureOptions {
  title?: string;
  prompt?: string;
  reply?: string;
  agent?: Trace["source"]["agent"];
  model?: string;
  extraMessages?: Message[];
  reasoning?: "raw" | "summary" | null;
  toolCalls?: number;
  tokens?: { input: number; output: number };
}

/** A small valid canonical trace. */
export function makeTrace(o: TraceFixtureOptions = {}): Trace {
  const model = o.model ?? "claude-opus-4-5";
  const toolCalls = Array.from({ length: o.toolCalls ?? 1 }, (_, i) => ({
    type: "tool_call" as const,
    id: `c${i}`,
    name: "Read",
    kind: "read" as const,
    arguments: { file_path: `src/file${i}.ts` },
  }));
  const messages: Message[] = [
    {
      role: "user",
      content: [{ type: "text", text: o.prompt ?? "Fix the flaky retry test in the HTTP client" }],
    },
    {
      role: "assistant",
      model,
      usage: {
        input_tokens: o.tokens?.input ?? 1000,
        output_tokens: o.tokens?.output ?? 200,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: null,
        cost_usd: null,
        estimated_cost_usd: null,
      },
      content: [
        ...(o.reasoning
          ? [{ type: "reasoning" as const, form: o.reasoning, text: "Probably a timer race." }]
          : []),
        { type: "text", text: o.reply ?? "Let me look at the retry logic." },
        ...toolCalls,
      ],
    },
    ...toolCalls.map(
      (c): Message => ({
        role: "tool",
        tool_call_id: c.id,
        name: "Read",
        is_error: false,
        content: [{ type: "text", text: "ok" }],
      }),
    ),
    ...(o.extraMessages ?? []),
  ];
  const t = buildTrace({
    agent: o.agent ?? "claude-code",
    agentVersion: "2.3.1",
    parserVersion: "parsers@1.0.0",
    messages,
    startedAt: "2026-11-20T15:02:11Z",
    durationMs: 60_000,
    title: o.title ?? null,
  });
  return {
    ...t,
    redaction: {
      redactor_version: "redact@0.1.0",
      counts: { path: 2 },
      passes: ["redact@0.1.0 (client)"],
      risk_flags: [{ code: "ner_persons", severity: "warn", message: "NER found 1 person name" }],
    },
  };
}

export function gzipTrace(trace: unknown): { body: Buffer; sha256: string } {
  const body = gzipSync(Buffer.from(JSON.stringify(trace), "utf8"));
  return { body, sha256: createHash("sha256").update(body).digest("hex") };
}

export const sourceKey = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Creates a user through the Clerk webhook path. `eligible` backdates ages so they can vote;
 * `acceptedTerms` (default true) records acceptance of the current Terms, which publishing needs.
 */
export async function createUser(
  t: TestContext,
  username: string,
  opts: { admin?: boolean; eligible?: boolean; reputation?: number; acceptedTerms?: boolean } = {},
): Promise<schema.UserRow> {
  const r = await t.services.users.upsertFromClerk({
    type: "user.created",
    data: {
      id: `clerk_${username}`,
      username,
      first_name: username,
      image_url: `https://img.test/${username}.png`,
      external_accounts: [
        {
          provider: "oauth_github",
          provider_user_id: String(Number.parseInt(sourceKey(username).slice(0, 8), 16)),
          username,
        },
      ],
      public_metadata: opts.admin ? { role: "admin" } : {},
    },
  });
  if (r.action !== "upserted") throw new Error("user not created");
  t.queue.take("github.refresh");
  const patch: Partial<typeof schema.users.$inferInsert> = {};
  if (opts.eligible !== false) {
    patch.githubCreatedAt = new Date(t.clock.now().getTime() - 400 * 86_400_000);
    patch.createdAt = new Date(t.clock.now().getTime() - 10 * 86_400_000);
  }
  if (opts.reputation !== undefined) {
    patch.reputation = opts.reputation;
    patch.repScore = opts.reputation;
  }
  if (opts.acceptedTerms !== false) {
    patch.tosAcceptedAt = t.clock.now();
    patch.tosVersion = TERMS_VERSION;
  }
  if (Object.keys(patch).length === 0) return r.user;
  const [u] = await t.db
    .update(schema.users)
    .set(patch)
    .where(eq(schema.users.id, r.user.id))
    .returning();
  return u!;
}

/** The stored blob key of one revision. Keys carry a random tag, so they are read from the row. */
export async function revisionBlobKey(
  t: TestContext,
  traceId: string,
  revision: number,
): Promise<string> {
  const [row] = await t.db
    .select({ blobKey: schema.traceRevisions.blobKey })
    .from(schema.traceRevisions)
    .where(
      and(eq(schema.traceRevisions.traceId, traceId), eq(schema.traceRevisions.revision, revision)),
    );
  if (!row) throw new Error(`No revision ${revision} of ${traceId}`);
  return row.blobKey;
}

/** Full CLI upload flow: create → PUT → complete → process (drains the queue). */
export async function uploadTrace(
  t: TestContext,
  userId: string,
  trace: unknown,
  opts: {
    publish?: boolean;
    key?: string;
    agent?: Trace["source"]["agent"];
    corruptBody?: Buffer;
    collectionId?: string;
    /** Passed to completeUpload as the web passes MIN_REDACTOR_VERSION. */
    minRedactorVersion?: string;
  } = {},
) {
  const { body, sha256 } = opts.corruptBody
    ? {
        body: opts.corruptBody,
        sha256: createHash("sha256").update(opts.corruptBody).digest("hex"),
      }
    : gzipTrace(trace);
  const res = await t.services.uploads.createUpload(userId, {
    agent: opts.agent ?? "claude-code",
    sourceKeyHash: sourceKey(opts.key ?? `claude-code:${Math.random()}`),
    sizeBytes: body.length,
    sha256,
    publish: opts.publish ?? false,
    ...(opts.collectionId ? { collectionId: opts.collectionId } : {}),
  });
  await t.blobs.put(blobKeys.incoming(res.uploadId), body);
  const completed = await t.services.uploads.completeUpload(
    userId,
    res.uploadId,
    opts.minRedactorVersion ? { minRedactorVersion: opts.minRedactorVersion } : {},
  );
  await t.drain();
  return { ...res, completed };
}
