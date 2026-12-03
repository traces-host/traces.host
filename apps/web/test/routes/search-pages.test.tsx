import type { BucketSpec } from "@traces-host/core-server";
import type { TestContext } from "@traces-host/core-server/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/explore",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => requestHeaders.current,
  cookies: async () => new Map(),
}));

import { GET as search } from "@/app/api/v1/traces/route";
import ExploreCollectionsPage from "@/app/explore/collections/page";
import ExplorePage from "@/app/explore/page";
import { IP_RATE_LIMITS, localIpBuckets } from "@/server/http";
import { call, createUser, seedTrace, setup, teardown } from "../helpers";
import { resetClerk } from "../mocks/clerk-server";

/** Server-rendered searches share the API's per-IP search limits (BETA_READINESS_PLAN.md W2). */

type Limits = Record<"search" | "collectionSearch", BucketSpec | null>;
const limits = IP_RATE_LIMITS as unknown as Limits;
let saved: Limits;
let t: TestContext;
beforeEach(async () => {
  resetClerk();
  saved = { ...limits };
  localIpBuckets.clear();
  t = await setup();
});
afterEach(async () => {
  Object.assign(limits, saved);
  localIpBuckets.clear();
  await teardown(t);
});

const fromIp = (ip: string) => {
  requestHeaders.current = new Headers({ "x-forwarded-for": ip });
};
const explore = async (params: Record<string, string>) =>
  renderToStaticMarkup(await ExplorePage({ searchParams: Promise.resolve(params) }));
const collections = async (params: Record<string, string>) =>
  renderToStaticMarkup(await ExploreCollectionsPage({ searchParams: Promise.resolve(params) }));
const NOTICE = "Too many searches";

describe("server-rendered search limits", () => {
  it("are off until the owner sets them", async () => {
    const owner = await createUser(t, "owner");
    await seedTrace(t, owner.id, { title: "Findable trace", publish: true });
    fromIp("203.0.113.1");
    for (let i = 0; i < 5; i++) {
      const html = await explore({ q: "findable" });
      expect(html).not.toContain(NOTICE);
      expect(html).toContain("Findable trace");
    }
  });

  it("limit /explore searches per IP, sharing the API's bucket", async () => {
    const owner = await createUser(t, "owner");
    await seedTrace(t, owner.id, { title: "Findable trace", publish: true });
    limits.search = { capacity: 2, refillPerSec: 1 / 60 };
    fromIp("203.0.113.1");
    expect(await explore({ q: "findable" })).toContain("Findable trace");
    // The API takes from the same bucket.
    const api = await call(search, "/api/v1/traces?q=findable", {
      headers: { "x-forwarded-for": "203.0.113.1" },
    });
    expect(api.status).toBe(200);
    const limited = await explore({ q: "findable" });
    expect(limited).toContain(NOTICE);
    expect(limited).toContain("about 60 seconds");
    expect(limited).not.toContain("Findable trace");
    // The search form still renders, so the visitor can try again.
    expect(limited).toContain('name="q"');

    // Without search parameters the page isn't limited; other IPs have their own bucket.
    expect(await explore({})).not.toContain(NOTICE);
    fromIp("203.0.113.2");
    expect(await explore({ q: "findable" })).toContain("Findable trace");
  });

  it("limit /explore/collections searches per IP", async () => {
    limits.collectionSearch = { capacity: 1, refillPerSec: 1 / 60 };
    fromIp("203.0.113.1");
    expect(await collections({ q: "datasets" })).not.toContain(NOTICE);
    expect(await collections({ q: "datasets" })).toContain(NOTICE);
    expect(await collections({})).not.toContain(NOTICE);
  });
});
