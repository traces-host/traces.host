import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: "Terms for using traces.host.",
};

export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service">
      <p>
        These terms govern your use of traces.host (the “Service”), including the website, the REST
        API and the <code>@traces-host/cli</code> command-line tool. By signing in or uploading, you
        agree to them.
      </p>
      <h2>1. Accounts</h2>
      <p>
        You sign in with GitHub through our authentication provider (Clerk). You are responsible for
        activity on your account, including API keys and CLI sessions you create. We may suspend or
        ban accounts that break these terms.
      </p>
      <h2>2. What you upload</h2>
      <ul>
        <li>
          You may only upload sessions you have the right to share. Do not upload content that
          belongs to your employer or a client unless you are allowed to publish it.
        </li>
        <li>
          Uploads are redacted on your machine before they are sent and are kept as private drafts
          until you publish them. You are responsible for reviewing every draft; automated redaction
          can miss secrets and personal data (see the <Link href="/disclaimer">Disclaimer</Link> and{" "}
          <Link href="/docs/redaction">Redaction docs</Link>).
        </li>
        <li>
          Do not upload malware, illegal content, or content that harasses or exposes other people.
        </li>
      </ul>
      <h2>3. Public-domain dedication (CC0)</h2>
      <p>
        When you publish a trace you dedicate it to the public domain under the{" "}
        <a
          href="https://creativecommons.org/publicdomain/zero/1.0/legalcode"
          target="_blank"
          rel="noopener noreferrer"
        >
          Creative Commons CC0 1.0 Universal
        </a>{" "}
        dedication, to the extent you hold rights in it. Anyone may copy, modify, redistribute and
        use published traces for any purpose, including training machine-learning models, without
        asking permission or giving credit.
      </p>
      <h2>4. Unpublishing, deletion and recall</h2>
      <p>
        You can unpublish or delete your traces at any time, and delete your account (which deletes
        all your traces and collections). We delete stored copies and invalidate cached exports that
        contain them.{" "}
        <strong>
          Copies that other people already downloaded or exported cannot be recalled, and the CC0
          dedication cannot be revoked for those copies.
        </strong>
      </p>
      <h2>5. Community features</h2>
      <p>
        Votes, reputation and reports are provided to surface useful traces. Do not manipulate votes
        (for example with multiple accounts). We may void votes, remove traces and adjust reputation
        to keep rankings fair.
      </p>
      <h2>6. Reports and takedowns</h2>
      <p>
        If a published trace contains your personal data, a secret, or content you own, use the{" "}
        <em>Report</em> button on the trace. Reports about leaked secrets or personal data hide the
        trace immediately while moderators review it. For other requests, contact the operator at
        the address listed in the <Link href="/privacy">Privacy notice</Link>.
      </p>
      <h2>7. No warranty; limitation of liability</h2>
      <p>
        The Service is provided “as is” and “as available”, without warranties of any kind. To the
        maximum extent permitted by law, the operator is not liable for any indirect, incidental or
        consequential damages, or for any loss arising from content you or others upload, including
        leaked secrets or personal data. You use the Service at your own risk.
      </p>
      <h2>8. Changes</h2>
      <p>
        We may update these terms. Material changes are announced on the site; continuing to use the
        Service after a change means you accept the updated terms.
      </p>
    </LegalPage>
  );
}
