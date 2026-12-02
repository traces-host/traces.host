import { cp, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emptyHints, type IdentityHints } from "@traces-host/redact";
import type { FetchLike } from "../src/api/client.js";
import { createContext, type TracesContext } from "../src/core/context.js";
import type { Keyring } from "../src/core/credentials.js";
import type { ClientIdentity } from "../src/identity.js";
import { resolvePaths } from "../src/paths.js";

/** The identity test contexts report (`cli/<version>` in the client header). */
export const TEST_CLIENT: ClientIdentity = { version: "0.2.3", packageName: "@traces-host/cli" };

export const FIXTURES = fileURLToPath(new URL("../../../fixtures/", import.meta.url));

export async function tempDir(prefix = "traces-cli-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function substitute(dir: string, vars: Record<string, string>): Promise<void> {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) await substitute(p, vars);
    else if (/\.(jsonl|json)$/.test(ent.name)) {
      let txt = await readFile(p, "utf8");
      let changed = false;
      for (const [k, v] of Object.entries(vars)) {
        if (txt.includes(`{{${k}}}`)) {
          txt = txt.replaceAll(`{{${k}}}`, v);
          changed = true;
        }
      }
      if (changed) await writeFile(p, txt);
    }
  }
}

/** Copies fixtures/<sub> into a temp dir (<tmp>/<dest>) replacing {{ROOT}}. */
export async function stageFixture(
  sub: string,
  dest = "data",
): Promise<{ tmp: string; root: string }> {
  const tmp = await tempDir();
  const root = join(tmp, dest);
  await cp(join(FIXTURES, sub), root, { recursive: true });
  await substitute(root, { ROOT: root });
  return { tmp, root };
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer | null;
}

export type Handler = (req: RecordedRequest) => Response | Promise<Response>;

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** A fetch mock that routes "METHOD url-substring" to handlers and records every request. */
export function mockFetch(routes: Record<string, Handler | Handler[]>) {
  const calls: RecordedRequest[] = [];
  const queues = new Map<string, Handler[]>();
  for (const [k, v] of Object.entries(routes)) queues.set(k, Array.isArray(v) ? [...v] : [v]);
  const fetchImpl: FetchLike = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    let body: Buffer | null = null;
    if (init?.body !== undefined && init.body !== null) {
      body = Buffer.from(await new Response(init.body as BodyInit).arrayBuffer());
    }
    const req: RecordedRequest = { method, url, headers, body };
    calls.push(req);
    const match = [...queues.keys()]
      .filter((k) => {
        const [m, ...rest] = k.split(" ");
        return m === method && url.includes(rest.join(" "));
      })
      .sort((a, b) => b.length - a.length)[0];
    if (!match)
      return json(404, { error: { code: "not_found", message: `no mock for ${method} ${url}` } });
    const q = queues.get(match)!;
    const h = q.length > 1 ? q.shift()! : q[0]!;
    return h(req);
  };
  return { fetch: fetchImpl, calls };
}

export function formBody(req: RecordedRequest): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(req.body?.toString("utf8") ?? ""));
}

export function jsonBody<T = Record<string, unknown>>(req: RecordedRequest): T {
  return JSON.parse(req.body?.toString("utf8") ?? "null") as T;
}

/** In-memory keyring; `fail: true` makes every call throw (keychain unavailable). */
export function memoryKeyring(
  opts: { fail?: boolean } = {},
): Keyring & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const guard = () => {
    if (opts.fail) throw new Error("Platform secure storage failure");
  };
  return {
    data,
    async get(s, a) {
      guard();
      return data.get(`${s}|${a}`) ?? null;
    },
    async set(s, a, v) {
      guard();
      data.set(`${s}|${a}`, v);
    },
    async delete(s, a) {
      guard();
      return data.delete(`${s}|${a}`);
    },
  };
}

export async function testContext(
  opts: {
    fetch?: FetchLike;
    keyring?: Keyring | null;
    env?: Record<string, string | undefined>;
    api?: string;
    now?: () => number;
  } = {},
): Promise<TracesContext & { dir: string }> {
  const dir = await tempDir();
  const env = { HOME: dir, ...opts.env };
  const paths = resolvePaths(
    {
      TRACES_CONFIG_DIR: join(dir, "config"),
      TRACES_STATE_DIR: join(dir, "state"),
      TRACES_CACHE_DIR: join(dir, "cache"),
    },
    dir,
  );
  const ctx = createContext({
    client: TEST_CLIENT,
    api: opts.api ?? "https://traces.test",
    env,
    fetch: opts.fetch,
    keyring: opts.keyring === undefined ? memoryKeyring() : opts.keyring,
    paths,
    now: opts.now,
  });
  return { ...ctx, dir };
}

export const TEST_HINTS: IdentityHints = {
  ...emptyHints(),
  usernames: ["jdoe"],
  homeDirs: ["/Users/jdoe"],
  fullNames: ["Jane Doe"],
};

export const stubCollectHints = async (
  o: { projectRoot?: string | null; deny?: string[]; allow?: string[] } = {},
) => ({
  ...TEST_HINTS,
  projectRoot: o.projectRoot ?? null,
  deny: o.deny ?? [],
  allow: o.allow ?? [],
});

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

export const UPLOAD_API = "https://traces.test";

/** Mock traces.host for `traces upload`: /me, /uploads, the storage PUT and the trace poll (`extra` overrides). */
export function uploadServer(
  extra: Parameters<typeof mockFetch>[0] = {},
  opts: { echoCollection?: boolean; me?: Record<string, unknown> } = {},
) {
  let n = 0;
  return mockFetch({
    [`GET ${UPLOAD_API}/api/v1/me`]: () =>
      json(200, {
        id: "u1",
        username: "jdoe",
        displayName: null,
        avatarUrl: null,
        reputation: 0,
        role: "user",
        canVote: false,
        tosAcceptedAt: null,
        ...opts.me,
      }),
    [`POST ${UPLOAD_API}/api/v1/uploads/`]: () =>
      json(200, { traceId: "t_1", status: "processing" }),
    [`POST ${UPLOAD_API}/api/v1/uploads`]: (req) => {
      n++;
      const b = jsonBody<{ sizeBytes: number; collectionId?: string }>(req);
      return json(200, {
        ...(opts.echoCollection !== false && b.collectionId
          ? { collectionId: b.collectionId }
          : {}),
        uploadId: `up_${n}`,
        traceId: "t_1",
        isUpdate: n > 1,
        putUrl: `https://bucket.test/up_${n}`,
        putHeaders: { "content-length": String(b.sizeBytes) },
        expiresAt: "2026-11-28T01:00:00Z",
      });
    },
    "PUT https://bucket.test/": () => new Response(null, { status: 200 }),
    [`GET ${UPLOAD_API}/api/v1/traces/t_1`]: () =>
      json(200, {
        id: "t_1",
        title: "t",
        status: "draft",
        author: { id: "u1", username: "jdoe", displayName: null, avatarUrl: null, reputation: 0 },
        agent: "claude-code",
        primaryModel: null,
        models: [],
        languages: [],
        tags: [],
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        messageCount: 1,
        toolCallCount: 0,
        turnCount: 1,
        upvotes: 0,
        downvotes: 0,
        quality: 0.5,
        myVote: null,
        publishedAt: null,
        createdAt: "2026-11-28",
        snippet: null,
        description: null,
        agentVersion: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        costUsd: null,
        estimatedCostUsd: null,
        costUnpricedModels: [],
        durationMs: null,
        toolKinds: {},
        sizeBytes: 1,
        redactionCounts: {},
        riskFlags: [],
        redactorVersions: [],
        blocked: false,
        lastError: null,
        downloadCount: 0,
        revision: 1,
        isOwner: true,
      }),
    // Last, so tests can replace the default routes.
    ...extra,
  });
}
