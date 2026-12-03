import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import PrivacyPage from "@/app/privacy/page";
import TermsPage from "@/app/terms/page";
import { DMCA_AGENT, LEGAL_EMAIL, SECURITY_REPORT_URL } from "@/components/legal-page";

/**
 * The private contact routes on the legal pages (docs/plans/PRODUCTION_READINESS_PLAN.md L1):
 * security reports go to GitHub's private vulnerability reporting, leaks to the Report button,
 * and owner values (legal email, DMCA agent) appear only once they are set.
 */
const terms = renderToStaticMarkup(<TermsPage />);
const privacy = renderToStaticMarkup(<PrivacyPage />);
const section = (html: string, id: string) => {
  const start = html.indexOf(`id="${id}"`);
  const next = html.indexOf("<h2", start + 1);
  return html.slice(start, next === -1 ? undefined : next);
};

describe("legal contact routes", () => {
  it("send security reports to private vulnerability reporting, never an issue", () => {
    expect(SECURITY_REPORT_URL).toBe(
      "https://github.com/traces-host/traces.host/security/advisories/new",
    );
    for (const html of [section(terms, "acceptable-use"), section(terms, "contact")]) {
      expect(html).toContain(`href="${SECURITY_REPORT_URL}"`);
    }
    expect(section(privacy, "contact")).toContain(`href="${SECURITY_REPORT_URL}"`);
    expect(section(privacy, "security")).toContain(`href="${SECURITY_REPORT_URL}"`);
    expect(terms + privacy).not.toContain("Security report");
  });

  it("point leaked data to the Report button, which needs no account", () => {
    expect(section(terms, "contact")).toContain("It works without an account");
    expect(section(privacy, "contact")).toContain("You do not need an account");
  });

  it("leave out the legal email and the DMCA agent until the owner sets them", () => {
    expect(LEGAL_EMAIL).toBeNull();
    expect(DMCA_AGENT).toBeNull();
    expect(terms + privacy).not.toContain("mailto:");
    expect(terms).not.toContain("Designated agent");
  });
});
