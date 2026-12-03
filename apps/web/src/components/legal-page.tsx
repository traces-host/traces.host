import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/page-header";

export const LEGAL_LAST_UPDATED = "2026-12-02";

/** The individual who operates traces.host and is the data controller. */
export const LEGAL_OPERATOR = "Owen Qwen";

/**
 * Public issue tracker: public questions, and the first step for private legal and privacy
 * requests (an issue that names only the type of request; we follow up privately).
 */
export const LEGAL_CONTACT_URL = "https://github.com/traces-host/traces.host/issues";

/**
 * Private security reports: GitHub's private vulnerability reporting, which the owner turns on in
 * the repository settings (docs/plans/PRODUCTION_READINESS_PLAN.md L1). SECURITY.md says the same.
 */
export const SECURITY_REPORT_URL =
  "https://github.com/traces-host/traces.host/security/advisories/new";

/**
 * Optional email address for legal and privacy requests. Owner value: the legal pages mention it
 * only once it is set, and GitHub stays the route until then.
 */
export const LEGAL_EMAIL = null as string | null;

/** A DMCA designated agent as registered with the US Copyright Office (17 U.S.C. § 512(c)(2)). */
export interface DmcaAgent {
  name: string;
  /** Postal address, as registered (it is public). */
  address: string;
  email: string;
  phone?: string;
  /** The Copyright Office's designation number, e.g. "DMCA-1234567". */
  registrationNumber: string;
}

/**
 * OWNER ACTION: fill this in after registering a designated agent with the US Copyright Office
 * (docs/plans/PRODUCTION_READINESS_PLAN.md L1). Until then the Terms' copyright section names no
 * agent and notices go through the route it describes.
 */
export const DMCA_AGENT = null as DmcaAgent | null;

/** Shared shell for the legal pages (Terms, Privacy notice, Disclaimer). */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="mx-auto flex max-w-3xl flex-col gap-8">
      <PageHeader title={title} description={`Last updated ${LEGAL_LAST_UPDATED}`} />
      <div className="prose-th">{children}</div>
    </article>
  );
}
