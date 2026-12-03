import type { TestContext } from "@traces-host/core-server/testing";
import { uploadTrace } from "@traces-host/core-server/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/t/x",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));

import TracePage from "@/app/t/[id]/page";
import { makeTrace, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk } from "../mocks/clerk-server";

/** The owner's view of a published Traces Code trace with an update waiting for review. */

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
  vi.restoreAllMocks();
});

async function publishedWithPending() {
  const owner = await userAndSignIn(t, "ada");
  const opts = { agent: "traces-code" as const, key: "tc" };
  const { traceId } = await uploadTrace(
    t,
    owner.id,
    makeTrace({ agent: "traces-code", tokens: { input: 1000, output: 200 } }),
    { ...opts, publish: true },
  );
  await uploadTrace(
    t,
    owner.id,
    makeTrace({ agent: "traces-code", tokens: { input: 3000, output: 600 } }),
    opts,
  );
  return traceId;
}

const render = async (id: string) =>
  renderToStaticMarkup(await TracePage({ params: Promise.resolve({ id }) }));

describe("trace page pending update", () => {
  it("reads a small pending update for its credit estimate", async () => {
    const id = await publishedWithPending();
    const read = vi.spyOn(t.services.traces, "getPendingContent");
    const html = await render(id);
    expect(html).toContain("A newer version of this session is waiting for review");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("doesn't parse a pending update above the inline size", async () => {
    const id = await publishedWithPending();
    await t.pg.query(
      `update trace_revisions set size_bytes = 400001
         where trace_id = $1 and revision = (select pending_revision from traces where id = $1)`,
      [id],
    );
    const read = vi.spyOn(t.services.traces, "getPendingContent");
    const html = await render(id);
    expect(html).toContain("A newer version of this session is waiting for review");
    expect(read).not.toHaveBeenCalled();
  });
});
