import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = {
  title: "Privacy notice",
  description: "What traces.host stores and why.",
};

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy notice">
      <h2>What we collect</h2>
      <ul>
        <li>
          <strong>Account data</strong> from GitHub via Clerk: GitHub user id, username, display
          name, avatar URL and account creation date (used for vote eligibility). We do not receive
          your GitHub password or private repositories.
        </li>
        <li>
          <strong>Traces you upload</strong>, after local redaction on your machine. Drafts are
          visible only to you and moderators; published traces are public.
        </li>
        <li>
          <strong>Activity</strong>: votes, reports, collections, exports, and rate-limit counters
          keyed by account and IP address.
        </li>
        <li>
          <strong>Operational logs</strong> (request metadata such as IP address and user agent)
          kept for a limited time for security and debugging.
        </li>
      </ul>
      <h2>What we don&apos;t collect</h2>
      <p>
        Raw session files never leave your machine; the CLI redacts them before upload. We do not
        store your CLI OAuth tokens or API key secrets — Clerk issues and stores them. We do not use
        advertising trackers.
      </p>
      <h2>Processors</h2>
      <ul>
        <li>Clerk (authentication)</li>
        <li>Railway (hosting, Postgres database and object storage)</li>
        <li>GitHub (public API lookups of account creation dates)</li>
      </ul>
      <h2>Retention and deletion</h2>
      <p>
        Incomplete uploads, superseded revisions and expired exports are deleted automatically;
        drafts stay until you delete them. You can delete any trace, or your whole account, from{" "}
        <Link href="/settings/account">Settings</Link>. Published traces may already have been
        downloaded or exported by others; those copies cannot be recalled.
      </p>
      <h2>Personal data in traces</h2>
      <p>
        If a published trace contains your personal data, report it with the <em>Report</em> button
        (choose “PII leak”). The trace is hidden immediately pending review.
      </p>
      <h2>Contact</h2>
      <p>Operator contact details: [to be completed by the operator].</p>
    </LegalPage>
  );
}
