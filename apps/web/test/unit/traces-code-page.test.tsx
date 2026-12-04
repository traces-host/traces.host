import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const pathname = vi.hoisted(() => ({ current: "/" }));
vi.mock("next/navigation", () => ({
  usePathname: () => pathname.current,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/server/auth", () => ({ getViewer: async () => null }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-clerk-auth-status": "signed-out" }),
}));

import { SiteFooter, SiteHeader } from "@/components/site-chrome";

/**
 * Server-render smoke tests of the header and footer links to /code. Rendered in memory. The page
 * itself is tested against a database in test/routes/traces-code-page.test.tsx.
 */

describe("site chrome", () => {
  async function header(path: string) {
    pathname.current = path;
    return renderToStaticMarkup(await SiteHeader({ theme: "system" }));
  }
  const codeLink = (html: string) => /<a[^>]*href="\/code"[^>]*>.*?<\/a>/.exec(html)?.[0];

  it("links to /code from the header for signed-out visitors, with a short label on mobile", async () => {
    const link = codeLink(await header("/"));
    expect(link).toBeDefined();
    expect(link).not.toContain('aria-current="page"');
    expect(link).toContain('<span class="sm:hidden">Code</span>');
    expect(link).toContain('<span class="hidden sm:inline">Traces Code</span>');
  });

  it("marks the header link as current on /code", async () => {
    expect(codeLink(await header("/code"))).toContain('aria-current="page"');
  });

  it("links to /code from the footer", () => {
    expect(renderToStaticMarkup(<SiteFooter />)).toMatch(
      /<a[^>]*href="\/code"[^>]*>Traces Code<\/a>/,
    );
  });
});
