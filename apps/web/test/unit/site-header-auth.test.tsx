import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));
const getViewer = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@/server/auth", () => ({ getViewer }));
const reportError = vi.hoisted(() => vi.fn());
vi.mock("@/server/error-sink", () => ({ reportError }));

import { SiteHeader } from "@/components/site-chrome";

/**
 * The proxy matcher skips static-looking paths such as /config.js, so the 404 pages scanners get
 * there render the header without clerkMiddleware. Clerk's auth() throws without it.
 */
describe("site header viewer lookup", () => {
  beforeEach(() => {
    getViewer.mockReset();
    getViewer.mockResolvedValue(null);
    reportError.mockReset();
  });

  const render = async () => renderToStaticMarkup(await SiteHeader({ theme: "system" }));

  it("renders signed out without looking up the viewer when the proxy did not run", async () => {
    requestHeaders.current = new Headers();
    const html = await render();
    expect(getViewer).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
    expect(html).toContain('aria-label="Sign in with GitHub"');
  });

  it("looks up the viewer when clerkMiddleware ran", async () => {
    requestHeaders.current = new Headers({ "x-clerk-auth-status": "signed-out" });
    await render();
    expect(getViewer).toHaveBeenCalledOnce();
  });

  it("still reports a failed lookup and renders signed out", async () => {
    requestHeaders.current = new Headers({ "x-clerk-auth-status": "signed-in" });
    getViewer.mockRejectedValueOnce(new Error("database unavailable"));
    const html = await render();
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      label: "[header] viewer lookup failed",
    });
    expect(html).toContain('aria-label="Sign in with GitHub"');
  });
});
