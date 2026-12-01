import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = {
  title: "Disclaimer",
  description: "Use traces.host at your own risk.",
};

export default function DisclaimerPage() {
  return (
    <LegalPage title="Disclaimer">
      <h2>Use at your own risk</h2>
      <p>
        traces.host, its CLI and the Traces Code agent are provided as is, without any warranty.
        Coding-agent sessions often contain secrets (API keys, tokens, passwords), personal data
        (names, emails, addresses), proprietary source code and details about your machine.{" "}
        <strong>
          Automated redaction reduces this risk but cannot eliminate it. You are solely responsible
          for what you upload and publish.
        </strong>
      </p>
      <h2>Redaction limitations</h2>
      <ul>
        <li>
          Rules and entropy checks miss secrets with unusual formats, split across lines, or encoded
          (e.g. base64).
        </li>
        <li>
          The local NER model misses some names and over-redacts others; it does not understand
          context.
        </li>
        <li>Proprietary code, business logic and internal hostnames are not treated as secrets.</li>
        <li>Screenshots and images are dropped, but text describing them is kept.</li>
      </ul>
      <p>
        Review every draft before publishing and use “Redact selection” for anything the tools
        missed. See <Link href="/docs/redaction">how redaction works</Link>.
      </p>
      <h2>Traces Code</h2>
      <ul>
        <li>
          Traces Code runs commands and edits files on your computer. Model output can be wrong or
          unsafe; review what it does, and use permissions and version control.
        </li>
        <li>
          What the agent sends for inference (prompts, code, files, tool output) goes to third-party
          model providers through our gateway <strong>without redaction</strong>. Redaction applies
          only when you upload a session with the CLI.
        </li>
        <li>Free inference and credit can change or end at any time.</li>
      </ul>
      <p>
        See the <Link href="/terms#traces-code">Terms</Link> and the{" "}
        <Link href="/privacy#traces-code">Privacy notice</Link>.
      </p>
      <h2>CC0 and irrevocability</h2>
      <p>
        Published traces are dedicated to the public domain under CC0-1.0. Others may download,
        export and redistribute them immediately. Unpublishing or deleting removes them from
        traces.host, but <strong>exports and downloads made before that cannot be recalled</strong>.
      </p>
      <h2>Using traces from the library</h2>
      <p>
        Traces are user-generated and may be inaccurate, unsafe, or contain content that should have
        been redacted. If you find leaked secrets or personal data, report the trace instead of
        using it. Do not run commands or code from traces without reviewing them.
      </p>
    </LegalPage>
  );
}
