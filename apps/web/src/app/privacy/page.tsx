import { DEFAULT_LIMITS } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import {
  LEGAL_CONTACT_URL,
  LEGAL_EMAIL,
  LEGAL_OPERATOR,
  LegalPage,
  SECURITY_REPORT_URL,
} from "@/components/legal-page";

export const metadata: Metadata = {
  title: "Privacy notice",
  description:
    "What personal data traces.host, its CLI and the Traces Code agent collect, why, who it is shared with, how long it is kept, and how to exercise your privacy rights.",
};

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/**
 * Our own backups on a separate Railway volume (ops/backup, docs/RUNBOOK.md). They must match the
 * `backup` service in .railway/railway.ts: BACKUP_KEEP_WEEKLY weeks (the longest any database copy
 * is kept) and BACKUP_DELETED_RETENTION_DAYS days. scripts/check-railway.ts fails when they don't.
 */
const BACKUP_DUMP_RETENTION = "4 weeks";
const BACKUP_DELETED_FILES_RETENTION = "30 days";

/**
 * Optional off-site copy of those backups (the backup service's OFFSITE_* variables). Fill both
 * in before setting OFFSITE_BUCKET; until then the page doesn't mention it.
 */
const OFFSITE_BACKUP_PROVIDER = null as string | null;
/** How long each off-site copy is kept, as it reads after "kept": e.g. "for 30 days". */
const OFFSITE_BACKUP_RETENTION = null as string | null;
/**
 * Days an open anonymous report keeps the reporter's contact address (owner-set in
 * `limits.anonymousReportContactRetentionDays`; null = until the report is resolved).
 */
const REPORT_CONTACT_RETENTION_DAYS = DEFAULT_LIMITS.anonymousReportContactRetentionDays;
/** Cleanup runs hourly: "Deleted within an hour after the report is resolved[, or …]". */
const REPORT_CONTACT_KEPT = `Deleted within an hour after the report is resolved${
  REPORT_CONTACT_RETENTION_DAYS === null
    ? ""
    : `, or ${REPORT_CONTACT_RETENTION_DAYS} days after you sent it if it is still open by then`
}`;

const SECTIONS = [
  ["who-we-are", "Who we are"],
  ["scope", "Scope of this notice"],
  ["summary", "Summary at a glance"],
  ["what-we-collect", "What we collect and why"],
  ["cli", "What the CLI does on your machine"],
  ["traces-code", "Traces Code and the inference gateway"],
  ["public", "What becomes public when you publish"],
  ["personal-data-in-traces", "Personal data inside traces"],
  ["how-we-use", "How we use personal data"],
  ["legal-bases", "Legal bases (GDPR and UK GDPR)"],
  ["sharing", "Who we share data with"],
  ["transfers", "International transfers"],
  ["retention", "How long we keep data"],
  ["security", "Security"],
  ["cookies", "Cookies and similar technologies"],
  ["your-rights", "Your rights"],
  ["children", "Children"],
  ["changes", "Changes to this notice"],
  ["contact", "Contact"],
] as const;

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy notice">
      <p>
        This notice explains what personal data traces.host collects, why, who it is shared with,
        how long it is kept and what rights you have. It is written to be read, so it uses short
        sections, lists and tables. Words such as “trace”, “draft”, “publish”, “Traces Code”,
        “inference gateway”, “model provider” and “credit” have the meaning given in the{" "}
        <Link href="/terms">Terms of Service</Link>.
      </p>

      <nav aria-label="Contents">
        <ol>
          {SECTIONS.map(([id, label]) => (
            <li key={id}>
              <a href={`#${id}`}>{label}</a>
            </li>
          ))}
        </ol>
      </nav>

      <h2 className="scroll-mt-24" id="who-we-are">
        1. Who we are
      </h2>
      <p>
        traces.host is operated by {LEGAL_OPERATOR}, an individual, not a company. In this notice
        “we”, “us” and “our” mean {LEGAL_OPERATOR} as the operator of traces.host, and “you” means
        anyone who uses the Service or whose personal data appears in it.
      </p>
      <p>
        For the purposes of the EU General Data Protection Regulation (GDPR), the UK GDPR and
        similar laws, {LEGAL_OPERATOR} is the <strong>controller</strong> of the personal data
        described here. We have not appointed a data protection officer or a representative in the
        EU or UK. You can reach us through the routes described under <a href="#contact">Contact</a>
        .
      </p>

      <h2 className="scroll-mt-24" id="scope">
        2. Scope of this notice
      </h2>
      <p>This notice covers personal data processed through:</p>
      <ul>
        <li>
          the traces.host website, including sign-in, drafts, publishing, voting, collections,
          reports and settings;
        </li>
        <li>
          the <code>traces</code> command-line tool (<code>@traces-host/cli</code>), to the extent
          it sends anything to us or to third parties on your behalf;
        </li>
        <li>
          the Traces Code coding agent and the traces.host inference gateway it uses, to the extent
          the agent sends anything to us or, through the gateway, to model providers; and
        </li>
        <li>
          the REST API at <code>/api/v1</code>.
        </li>
      </ul>
      <p>
        It does not cover third-party websites or services you reach from traces.host, such as
        GitHub, Clerk or Hugging Face, which have their own privacy policies. It does not cover how
        model providers use the requests the gateway forwards to them, which their own terms and
        privacy policies govern (see <a href="#traces-code">section 6</a>). It does not cover what
        Traces Code does on your computer at your direction, such as the commands it runs or the
        websites and other services it contacts directly. It also does not cover what other people
        do with published traces after downloading them (see <a href="#public">section 7</a>).
      </p>

      <h2 className="scroll-mt-24" id="summary">
        3. Summary at a glance
      </h2>
      <ul>
        <li>
          You sign in with GitHub through our authentication provider, Clerk. We keep your GitHub
          id, username, display name, avatar URL and GitHub account creation date.{" "}
          <strong>We do not store your account’s email address</strong>; Clerk does. If you report a
          trace without signing in, you may leave an email address so that we can reach you; we
          delete it within an hour after the report is resolved.
        </li>
        <li>
          The CLI reads your coding-agent sessions and redacts them <strong>on your machine</strong>
          . Raw session files never leave your computer. Only the redacted trace is uploaded.
        </li>
        <li>
          Uploaded traces start as private drafts, visible only to you and our admins. Publishing is
          your choice. A published trace is public, searchable, downloadable by anyone and dedicated
          to the public domain under CC0. Copies others have taken cannot be recalled.
        </li>
        <li>
          Traces can contain personal data about you or other people even after redaction. Review
          every draft before you publish it, and report leaks with the <em>Report</em> button.
        </li>
        <li>
          Traces Code, our coding agent, gets free model access through our inference gateway. The
          gateway forwards what the agent sends (prompts, code, file contents, tool output) to
          third-party model providers to generate responses.{" "}
          <strong>We do not store that content</strong>; we keep usage metadata such as token counts
          and cost. Model providers process it under their own terms and may keep it under their own
          policies.
        </li>
        <li>
          Traces Code does not upload your sessions by itself. They stay on your computer unless you
          upload one with the CLI, either yourself or by asking Traces Code to (
          <code>/traces upload</code>), and the CLI redacts it and uploads a private draft first.
        </li>
        <li>
          Publishing a Traces Code trace can earn usage credit. We keep a record of credit and
          automatically flag patterns that may indicate abuse of it, such as deleting credited
          traces, for review by our admins.
        </li>
        <li>
          We process IP addresses for rate limiting and abuse prevention and delete those records
          after 7 days of inactivity.
        </li>
        <li>
          No analytics, no advertising, no tracking pixels, no selling or sharing of personal data
          for advertising, and no telemetry in the CLI.
        </li>
        <li>
          Our providers are Clerk (sign-in), Railway (hosting, database and file storage) and, for
          Traces Code, the model providers our admins choose. The data we store is stored in the
          United States.
        </li>
        <li>
          You can delete any trace, or your whole account, yourself at any time. Account deletion is
          immediate and permanent.
        </li>
      </ul>

      <h2 className="scroll-mt-24" id="what-we-collect">
        4. What we collect and why
      </h2>
      <p>
        We collect personal data from four sources: GitHub and Clerk when you sign in, content you
        upload or create, technical data from your requests, and data we generate while running the
        Service, including the inference gateway that Traces Code uses. Retention periods are
        summarised here and listed in full under <a href="#retention">How long we keep data</a>.
      </p>

      <h3 className="scroll-mt-24" id="from-sign-in">
        4.1 From GitHub and Clerk when you sign in
      </h3>
      <p>
        Sign-in is only available with a GitHub account, through Clerk. When you sign in, Clerk
        receives your GitHub profile (including your email address) and sends us your Clerk profile.
        We keep only the fields listed below and discard the rest, including your email address. We
        also ask GitHub’s public API for your account’s creation date (and your username, if Clerk
        did not provide it), retrying if GitHub is unavailable.
      </p>
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Why</th>
            <th>Legal basis</th>
            <th>Kept</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              Clerk user id, GitHub numeric id, GitHub username, display name (first and last name
              from your GitHub profile), avatar URL
            </td>
            <td>
              To create and run your account, show your public profile and attribute your published
              traces
            </td>
            <td>Contract</td>
            <td>Until you delete your account</td>
          </tr>
          <tr>
            <td>Your public traces.host username</td>
            <td>
              Your public handle. It is your GitHub username, or a generated <code>user-xxxx</code>{" "}
              name, and may be changed if it conflicts with another account
            </td>
            <td>Contract</td>
            <td>Until you delete your account</td>
          </tr>
          <tr>
            <td>
              GitHub account creation date (from GitHub’s public API) and when we last checked it
            </td>
            <td>
              To check vote eligibility and limit fake-account voting, and to apply any lower Traces
              Code usage limits and credit set for new accounts
            </td>
            <td>Legitimate interests</td>
            <td>Until you delete your account</td>
          </tr>
        </tbody>
      </table>
      <p>
        <strong>We do not store your account’s email address.</strong> Clerk holds it as part of
        your sign-in account. traces.host does not send you emails. We never receive your GitHub
        password, and signing in does not give us access to your private repositories.
      </p>

      <h3 className="scroll-mt-24" id="content">
        4.2 Content you upload
      </h3>
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Why</th>
            <th>Legal basis</th>
            <th>Kept</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              Redacted traces: title, description, tags, prompts, assistant messages, reasoning,
              tool calls and outputs, plus metadata such as agent and version, models, token usage,
              cost, duration, languages, tool names, the day the session started, redaction counts
              and risk flags
            </td>
            <td>
              To store your drafts, let you review and edit them, and show published traces to the
              public
            </td>
            <td>Contract; consent for publishing (see section 10)</td>
            <td>Until you delete the trace or your account</td>
          </tr>
          <tr>
            <td>
              First-prompt excerpt (up to 4,000 characters) and a search index of prompt and
              assistant text
            </td>
            <td>
              Search. The index is built for drafts too, but search only ever returns published
              traces
            </td>
            <td>Contract</td>
            <td>Same as the trace</td>
          </tr>
          <tr>
            <td>
              Earlier revisions of a trace (after a re-upload, edit, manual redaction or a
              recalculation of its cost estimate)
            </td>
            <td>Replaced by the new revision</td>
            <td>Contract</td>
            <td>
              Old files are deleted when the new revision is stored, or at the latest by the next
              hourly cleanup
            </td>
          </tr>
          <tr>
            <td>
              Text you remove with <em>Redact selection</em>, stored encrypted
            </td>
            <td>So that it is removed again from later uploads of the same session</td>
            <td>Contract</td>
            <td>Same as the trace; deleted with the content of a trace removed by a moderator</td>
          </tr>
        </tbody>
      </table>
      <p>
        A <strong>draft</strong> is visible only to you and our admins. A <strong>published</strong>{" "}
        trace is public (see <a href="#public">section 7</a>). If you unpublish a trace it becomes a
        draft again. Traces in other states (processing, failed, quarantined) are visible only to
        you and admins; traces removed by a moderator are visible only to admins.
      </p>

      <h3 className="scroll-mt-24" id="community">
        4.3 Collections, votes, likes and reports
      </h3>
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Why</th>
            <th>Legal basis</th>
            <th>Kept</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              Collections you create: name, title, description, README, tags, public or private
              setting, contributors and the invitations you sent (who, when, and when they were
              accepted), items with who added them and any notes
            </td>
            <td>To let you curate and share sets of traces</td>
            <td>Contract</td>
            <td>Until you delete the collection or your account</td>
          </tr>
          <tr>
            <td>Votes on traces and likes on collections</td>
            <td>Ranking, reputation and showing counts</td>
            <td>Contract; legitimate interests</td>
            <td>
              Until you remove the vote or like, the trace or collection is deleted, or you delete
              your account
            </td>
          </tr>
          <tr>
            <td>Exports you request: filters, a manifest of the trace ids included</td>
            <td>To build the dataset you asked for</td>
            <td>Contract</td>
            <td>
              The zip file is deleted 24 hours after it is built; the record is kept until you
              delete your account. Exports of a collection are deleted with the collection
            </td>
          </tr>
          <tr>
            <td>
              Reports you file: the trace, the reason, any details you write (up to 2,000
              characters), status and resolution
            </td>
            <td>Moderation, removing leaked secrets and personal data, abuse prevention</td>
            <td>Legitimate interests</td>
            <td>Indefinitely; anonymised if you delete your account</td>
          </tr>
          <tr>
            <td>
              Reports filed without signing in: the trace, the reason, any details you write (up to
              2,000 characters), status and resolution. No account is linked to them
            </td>
            <td>Moderation, removing leaked secrets and personal data, abuse prevention</td>
            <td>Legitimate interests</td>
            <td>Indefinitely</td>
          </tr>
          <tr>
            <td>
              The email address you leave with a report filed without signing in, if you leave one
              (optional, up to 254 characters). Only admins see it; it is never published
            </td>
            <td>To ask you about the report or tell you what we did</td>
            <td>Legitimate interests</td>
            <td>{REPORT_CONTACT_KEPT}</td>
          </tr>
        </tbody>
      </table>

      <h3 className="scroll-mt-24" id="technical">
        4.4 Technical data
      </h3>
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Why</th>
            <th>Legal basis</th>
            <th>Kept</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>IP address, stored as part of rate-limit records together with the action</td>
            <td>Rate limiting and abuse prevention on uploads, votes, reports, exports and more</td>
            <td>Legitimate interests</td>
            <td>Deleted after 7 days without activity on that record</td>
          </tr>
          <tr>
            <td>
              A keyed one-way hash of your IP address (not the address itself), stored with a report
              you file without signing in
            </td>
            <td>To recognise repeated reports from the same connection and prevent abuse</td>
            <td>Legitimate interests</td>
            <td>Deleted within an hour after the report is resolved</td>
          </tr>
          <tr>
            <td>
              CLI and Traces Code sign-in requests: a hashed device code, the user code, the client
              (the CLI or Traces Code) and its version, the redactor version where there is one, and
              the client’s user agent
            </td>
            <td>To link the CLI or Traces Code to your account securely</td>
            <td>Contract</td>
            <td>24 hours (codes are only valid for 15 minutes)</td>
          </tr>
          <tr>
            <td>
              Upload metadata: agent name, a one-way hash of the agent and session id, size, file
              hash, CLI and redactor versions, publish flag, target collection, errors
            </td>
            <td>
              To process uploads, recognise re-uploads of the same session, reject outdated CLI
              versions and debug failures
            </td>
            <td>Contract; legitimate interests</td>
            <td>
              Upload records: 30 days. The session hash and redactor version stay with the trace
            </td>
          </tr>
          <tr>
            <td>
              Error reports: when something fails unexpectedly on our servers or in your browser on
              traces.host, the error’s type, message and code locations (stack trace), the time,
              which part of the Service it happened in and its software version, and for requests
              the method, the page or API path (without its query string) and a random request id.
              Reports carry no IP address, user agent, cookies or request content, and database
              query values are removed before they are stored. An error message can still mention
              something like a username or a trace id
            </td>
            <td>To find and fix faults and keep the Service available</td>
            <td>Legitimate interests</td>
            <td>See the retention table</td>
          </tr>
          <tr>
            <td>
              Request data seen by our hosting platform (for example IP address, user agent and
              path)
            </td>
            <td>Operating and securing the infrastructure</td>
            <td>Legitimate interests</td>
            <td>Under the hosting provider’s own log retention</td>
          </tr>
        </tbody>
      </table>
      <p>
        Our application does not itself log request IP addresses, user agents or request content,
        and its logger redacts file-storage links and credentials. Unexpected errors also go to our
        own error tracker, which runs on Railway with its own database and which only our admins can
        see; it alerts our admins in a chat channel with a one-line summary of a new or returning
        error. The inference gateway logs the usage metadata of each request (see{" "}
        <a href="#inference-data">section 4.6</a>), but not the content of requests or responses.
        Our hosting provider, Railway, collects these logs and may record request metadata in its
        own platform logs.
      </p>

      <h3 className="scroll-mt-24" id="generated">
        4.5 Data we generate
      </h3>
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Why</th>
            <th>Legal basis</th>
            <th>Kept</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Reputation score, tier and the reputation events behind it</td>
            <td>Ranking traces, weighting votes and enabling trusted reporting</td>
            <td>Legitimate interests</td>
            <td>
              Until you delete your account; entries in other users’ histories that relate to you
              stay without a link to you
            </td>
          </tr>
          <tr>
            <td>
              Moderation records: quarantine and removal decisions, ban status and reason, vote
              voiding
            </td>
            <td>Keeping the library safe, enforcing the Terms, legal records</td>
            <td>Legitimate interests; legal obligation where applicable</td>
            <td>See the retention table</td>
          </tr>
          <tr>
            <td>
              If a banned account is deleted: its GitHub numeric id, the ban reason and the ban date
            </td>
            <td>
              Preventing banned users from returning by deleting and recreating their account.
              Signing up again with that GitHub account creates a banned account
            </td>
            <td>Legitimate interests</td>
            <td>Until an admin lifts the ban</td>
          </tr>
          <tr>
            <td>Admin audit log: which admin did what, to what, and details</td>
            <td>Accountability for moderation actions</td>
            <td>Legitimate interests</td>
            <td>Indefinitely; the admin is unlinked if their account is deleted</td>
          </tr>
          <tr>
            <td>The time and version of the Terms and Disclaimer you accepted</td>
            <td>Record of acceptance, which publishing requires</td>
            <td>Contract; legitimate interests</td>
            <td>Until you delete your account</td>
          </tr>
          <tr>
            <td>Account role (user or admin), account creation and update times</td>
            <td>Running the account</td>
            <td>Contract</td>
            <td>Until you delete your account</td>
          </tr>
        </tbody>
      </table>
      <h3 className="scroll-mt-24" id="inference-data">
        4.6 Traces Code inference and credit
      </h3>
      <p>
        When Traces Code sends a request through the inference gateway, the gateway forwards the
        content to a model provider and streams the response back. It does not store the content of
        requests or responses (see <a href="#traces-code">section 6</a>). It keeps the following
        metadata.
      </p>
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Why</th>
            <th>Legal basis</th>
            <th>Kept</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              Per-request usage records: your account, the model, the provider and the provider API
              key used (by internal id), a hashed session key, token counts (input, output, cache
              read and cache write), whether those counts were estimated because the provider did
              not report them, cost, how much of the cost was paid by credit, the request’s status
              and HTTP status, its duration and its time
            </td>
            <td>
              Enforcing usage limits, showing you your usage, running and paying for the gateway,
              and detecting abuse
            </td>
            <td>Contract; legitimate interests</td>
            <td>90 days</td>
          </tr>
          <tr>
            <td>
              Per-session token totals: your account, the hashed session key, input and output
              tokens, the number of requests, and the times of the first and last request
            </td>
            <td>
              Verifying how many tokens our gateway served for a session before granting credit
            </td>
            <td>Contract; legitimate interests</td>
            <td>180 days after the session’s last request</td>
          </tr>
          <tr>
            <td>
              Sticky routing records: the hashed session key, the model, your account, and the
              provider and provider API key assigned to that session
            </td>
            <td>Sending the requests of one session to the same provider and key</td>
            <td>Contract; legitimate interests</td>
            <td>Deleted after 7 days without use</td>
          </tr>
          <tr>
            <td>
              Usage windows: how much you have spent in your current 5-hour and weekly windows, and
              when each window started
            </td>
            <td>Enforcing usage limits</td>
            <td>Contract</td>
            <td>Replaced when a new window starts; deleted when you delete your account</td>
          </tr>
          <tr>
            <td>
              Limits an admin sets for your account: different 5-hour or weekly limits, a block on
              inference, and an admin note
            </td>
            <td>Managing free inference fairly, and preventing abuse</td>
            <td>Legitimate interests</td>
            <td>Until changed, or until you delete your account</td>
          </tr>
          <tr>
            <td>
              Credit records: each grant (with the trace id, the hashed session key and the tokens
              counted), what remains of it and when it expires, spending, expiry, credit taken back
              when a credited trace is unpublished, deleted or removed, debt, and grants or
              revocations by admins
            </td>
            <td>
              Granting, spending, expiring and taking back credit, and showing you your balance and
              history
            </td>
            <td>Contract; legitimate interests</td>
            <td>
              Until you delete your account. Credit itself expires 30 days after it is granted (or
              later, if an admin grants it with a longer expiry); the record of it stays
            </td>
          </tr>
          <tr>
            <td>
              Credit flags: the kind and severity of the flag, the trace id, amounts, counts,
              related credit event ids, how often and when it was raised, and its review status,
              reviewer and review note
            </td>
            <td>
              Preventing abuse of credit and fraud (see <a href="#credit-abuse">section 6</a>)
            </td>
            <td>Legitimate interests</td>
            <td>
              Until you delete your account. Admin reviews of flags are also recorded in the admin
              audit log
            </td>
          </tr>
        </tbody>
      </table>
      <p>
        The <strong>hashed session key</strong> is a one-way SHA-256 hash of the Traces Code session
        id, computed on your computer. The gateway stores only this hash. Requests also carry the
        raw session id and other headers that OpenCode adds, such as a project id; the gateway does
        not store or log them and does not pass them to model providers. The hash is the same one
        that an upload of that session carries (see the upload metadata in{" "}
        <a href="#technical">section 4.4</a>), which is how we match a published trace with the
        gateway’s totals for that session.
      </p>
      <p>
        We do not collect payment details (the Service, including Traces Code inference, is free),
        and we do not intentionally collect special-category data such as health or religious
        information. Such data could still appear in a trace you upload (see{" "}
        <a href="#personal-data-in-traces">section 8</a>) or in a request Traces Code sends to a
        model provider (see <a href="#traces-code">section 6</a>).
      </p>

      <h2 className="scroll-mt-24" id="cli">
        5. What the CLI does on your machine
      </h2>
      <p>
        The CLI reads local session files from supported coding agents (Claude Code, Codex, Pi,
        OpenCode, Gemini CLI and Traces Code). It only reads them, never changes them, and does all
        of the following locally:
      </p>
      <ul>
        <li>
          <strong>Raw sessions never leave your machine.</strong> The CLI converts a session to the
          traces.host format, redacts it, runs a verification pass that blocks the upload if it
          finds something it should have removed, and only then uploads the redacted result directly
          to file storage.
        </li>
        <li>
          <strong>Identity hints stay local.</strong> To find your identity in a session, the CLI
          collects hints such as your OS username, home directory, hostname, full name, git name and
          email, git remote owners, GitHub username and your own deny-list. These hints are used for
          redaction only and are never uploaded.
        </li>
        <li>
          <strong>Some content is dropped entirely:</strong> images, vendor system prompts and
          encrypted reasoning. Sensitive files such as <code>.env</code> files, keys and shell
          history are replaced wholesale. Branch names are dropped from the session’s metadata. The
          start time keeps only the day, and messages keep only their time offset from the start.
          Very large tool outputs are truncated. The project folder becomes{" "}
          <code>/workspace/project</code> unless you choose to keep its name. Uploaded traces have
          no author, hostname, OS user, working directory or git remote fields.
        </li>
        <li>
          <strong>Local storage.</strong> Your credentials are stored in your operating system’s
          keychain (or, if that is unavailable, in a file readable only by you). The CLI also keeps
          its redaction settings, a record of uploads, whether you accepted the first-run
          disclaimer, your cached GitHub username, models you declined to download, a cache of
          redacted session summaries and downloaded models in configuration, state and cache folders
          on your machine. We have no access to any of this.
        </li>
        <li>
          <strong>No telemetry.</strong> The CLI has no analytics, crash reporting or update checks.
          It only talks to the traces.host API, the short-lived file-storage links the API gives it,
          Clerk (only when the Service uses OAuth device-grant sign-in) and, if you agree, Hugging
          Face.
        </li>
      </ul>
      <h3 className="scroll-mt-24" id="hugging-face">
        Optional model download from Hugging Face
      </h3>
      <p>
        The CLI can use a local named-entity-recognition model to find names, organisations,
        locations and similar details. The model weights are downloaded from Hugging Face
        (huggingface.co) <strong>only after you agree at a prompt</strong>. The download is about
        110 MB or about 950 MB depending on the model, and its checksum is verified. Hugging Face
        sees an ordinary download request from your machine, including your IP address, under{" "}
        <ExternalLink href="https://huggingface.co/privacy">its own privacy policy</ExternalLink>.
        No trace content is sent to Hugging Face: the model runs on your computer.
      </p>
      <p>
        When you sign the CLI in, you approve the request in your browser; we then ask Clerk to
        create an API key for the CLI. If the Service uses the alternative OAuth device-grant mode
        instead, the CLI requests the “profile”, “email” and “offline access” scopes from Clerk and
        gets short-lived tokens, which <code>traces logout</code> revokes; Clerk already holds your
        email address, and we still do not store it.
      </p>
      <p>
        Redaction is described in detail in <Link href="/docs/redaction">how redaction works</Link>.
      </p>

      <h2 className="scroll-mt-24" id="traces-code">
        6. Traces Code and the inference gateway
      </h2>
      <p>
        Traces Code is an open-source coding agent based on OpenCode. It runs on your computer. You
        sign in with your traces.host account using the same device sign-in as the CLI, which
        creates an API key named “Traces Code” (followed by the sign-in code) that you can revoke in{" "}
        <Link href="/settings/tokens">Settings → Tokens</Link>. The agent exchanges that key for
        short-lived tokens to use the inference gateway. Model use is free to you; we pay the model
        providers.
      </p>
      <h3 className="scroll-mt-24" id="model-providers">
        What is sent to model providers
      </h3>
      <ul>
        <li>
          To answer you, the agent sends requests to our inference gateway. A request contains what
          the agent needs the model to see: your prompts, the conversation so far, code and file
          contents, the output of commands and other tools, and images you add. Anything the agent
          reads on your computer can end up in a request, including secrets and personal data.{" "}
          <strong>
            These requests are not redacted. Redaction only happens when you upload a session with
            the CLI.
          </strong>
        </li>
        <li>
          The gateway forwards each request to a third-party model provider chosen by our admins,
          through an OpenAI-compatible or Anthropic-compatible API, and streams the response back.
          It may convert the request between these two formats.{" "}
          <strong>The gateway does not store the content of requests or responses.</strong> It keeps
          only the metadata listed in <a href="#inference-data">section 4.6</a>.
        </li>
        <li>
          The model provider processes the content to generate the response, under its own terms and
          privacy policy, and may keep it as those allow. We send requests under our own accounts
          with the providers. The gateway does not add your username, account id or IP address to
          them, but the content itself may identify you or other people.
        </li>
        <li>
          Admins can change which providers serve which models at any time. If your project contains
          personal data about other people, or material you are not allowed to share with third
          parties, the agent may send it to a model provider; see the{" "}
          <Link href="/terms#traces-code">Terms on Traces Code</Link>.
        </li>
      </ul>
      <h3 className="scroll-mt-24" id="traces-code-local">
        What stays on your computer
      </h3>
      <ul>
        <li>
          <strong>Sessions stay local.</strong> Traces Code stores your sessions, including your
          prompts and its replies, in its own database on your computer.{" "}
          <strong>It does not upload them to traces.host by itself.</strong> A session only reaches
          traces.host if you upload it with the <code>traces</code> CLI, which redacts it on your
          computer and uploads it as a private draft unless you choose to publish it, as for any
          other agent (see <a href="#cli">section 5</a>). You can run the CLI yourself, or ask
          Traces Code to run your installed CLI with <code>/traces upload</code> or{" "}
          <code>/traces publish</code>. Traces Code then shows you the redaction report and asks you
          to confirm before the CLI uploads anything; Traces Code itself never sends the session.
          Publishing remains your choice.
        </li>
        <li>
          <strong>Local storage.</strong> The agent keeps its traces.host API key, settings and
          other data in its own folders and credential store on your computer. We have no access to
          any of this.
        </li>
        <li>
          <strong>Tools you use.</strong> When you or the agent run commands, fetch web pages or
          connect to MCP servers or other services you configure, those requests go directly from
          your computer to the services involved, not through traces.host, and we do not see them.
          For example, if you pair a phone for notifications, OpenCode’s notification relay delivers
          encrypted notifications, which can include text from the session, to that phone.
        </li>
      </ul>
      <h3 className="scroll-mt-24" id="usage-limits">
        Usage limits
      </h3>
      <p>
        Free inference is subject to a 5-hour and a weekly usage limit, measured in US dollars of
        model cost. Admins set these limits and can change them, set different limits for an
        individual account, or block an account from inference. Admins can also set lower limits for
        new accounts, meaning accounts whose GitHub account is younger than an age they choose or
        whose GitHub account age we don’t know. Free inference pauses for everyone while total use
        is over an hourly or daily cap. If a request ends before the model provider reports its
        token counts, we count an estimate. You can see your usage, limits and credit in{" "}
        <Link href="/settings/usage">Settings → Usage</Link>.
      </p>
      <h3 className="scroll-mt-24" id="credit">
        Credit for published Traces Code traces
      </h3>
      <p>
        Publishing a Traces Code trace can earn usage credit, which is spent before your regular
        limits. Credit is only granted for tokens our gateway verifiably served for that session: we
        compare the token counts in the published trace with the gateway’s per-session totals,
        matched by the hashed session key (see <a href="#inference-data">section 4.6</a>).
        Unpublishing, deleting or removal of a credited trace takes back some or all of its credit.
        The full rules are in the <Link href="/terms#traces-code">Terms</Link>.
      </p>
      <h3 className="scroll-mt-24" id="credit-abuse">
        Monitoring for credit abuse
      </h3>
      <p>Free inference and credit cost us money, so we monitor credit for abuse:</p>
      <ul>
        <li>
          We record every credit event: grants, spending, expiry, credit taken back when a credited
          trace is unpublished, deleted or removed, and debt.
        </li>
        <li>
          Our system automatically raises a flag when it sees patterns that may indicate abuse, such
          as deleting a credited trace, unpublishing credited traces repeatedly, credit being taken
          back after it was already spent, and debt that is cleared (debt that stays unchanged for
          15 days is cleared automatically). Flags contain amounts, counts and ids (such as trace
          and credit event ids), not trace content.
        </li>
        <li>
          Flags are reviewed by our admins. A flag does not change your access, credit or account by
          itself. After reviewing it, an admin may dismiss it, or may limit or block your use of the
          inference gateway, revoke credit, or take other action under the{" "}
          <Link href="/terms">Terms</Link>. Reviews are recorded in the admin audit log.
        </li>
        <li>
          We do this on the basis of our legitimate interests in preventing abuse and fraud and in
          keeping free inference sustainable, and, for the credit records themselves, to perform our
          contract with you (see <a href="#legal-bases">section 10</a>).
        </li>
        <li>
          Credit records and flags are kept until you delete your account, and are deleted with it
          (see <a href="#retention">section 13</a>). You can see your credit history in{" "}
          <Link href="/settings/usage">Settings → Usage</Link>, and you can ask for the flags about
          your account, or object to this processing, as described under{" "}
          <a href="#your-rights">Your rights</a>.
        </li>
      </ul>

      <h2 className="scroll-mt-24" id="public">
        7. What becomes public when you publish
      </h2>
      <p>
        Publishing is always your choice: you tick a CC0 confirmation on the website, set{" "}
        <code>acceptCc0</code> in the API, or confirm in the CLI. When a trace is published:
      </p>
      <ul>
        <li>
          The full redacted trace content and its metadata are shown on a public page, together with
          your username, avatar and reputation.
        </li>
        <li>
          The trace is listed on your public profile at <code>/u/&lt;username&gt;</code>.
        </li>
        <li>Published trace pages can be indexed by search engines.</li>
        <li>
          Anyone can download a published trace, and any signed-in user can export published traces
          in bulk (up to 10,000 traces per export). Exports do not contain an author field, but each
          trace id links back to its page, and the manifest names the collection owner.
        </li>
        <li>
          The trace is dedicated to the public domain under{" "}
          <ExternalLink href="https://creativecommons.org/publicdomain/zero/1.0/legalcode">
            CC0 1.0
          </ExternalLink>
          . Anyone may copy and reuse it for any purpose, including training machine-learning
          models, without credit. Text in public collections is treated the same way.
        </li>
        <li>
          <strong>Published content cannot be recalled.</strong> Unpublishing or deleting removes a
          trace from traces.host and invalidates exports that contain it, but copies already
          downloaded or exported by others stay with them.
        </li>
      </ul>
      <p>
        Every account has a public profile from the time you sign up, even if you never publish. It
        shows your avatar, display name, username, reputation and tier, join date, published traces,
        public collections and collections you contribute to, and search engines can index it, as
        they can public collection pages. Individual votes and likes are not shown publicly. Private
        collections are visible only to their owner, contributors and admins, and are not indexed.
        See also the <Link href="/disclaimer">Disclaimer</Link> and{" "}
        <Link href="/terms#copyright">the Terms on content and copyright</Link>.
      </p>

      <h2 className="scroll-mt-24" id="personal-data-in-traces">
        8. Personal data inside traces
      </h2>
      <p>
        Coding-agent sessions often contain personal data: your name, your colleagues’ names,
        emails, addresses, customer records in test data, or details about your machine. Local
        redaction removes much of this but <strong>cannot guarantee</strong> to remove all of it. It
        can miss unusual, split or encoded secrets, the name-recognition model is imperfect, and
        context can reveal who someone is even when names are removed.
      </p>
      <ul>
        <li>
          <strong>Your responsibility.</strong> Review every draft before publishing and use “Redact
          selection” for anything the tools missed. Do not upload or publish other people’s personal
          data unless you are allowed to, as set out in the{" "}
          <Link href="/terms#acceptable-use">acceptable use rules</Link>.
        </li>
        <li>
          <strong>Our role.</strong> We host what you upload and do not re-scan it on the server. We
          are the controller for personal data stored on traces.host, including personal data about
          other people that appears in traces. If you are one of those people, this notice applies
          to you: the source of the data is the user who uploaded the trace. Because we do not know
          who is mentioned in a trace, we cannot contact you directly; this notice is how we inform
          you.
        </li>
        <li>
          <strong>Reporting a leak.</strong> Use the <em>Report</em> button on the trace and choose
          “Personal information leak” or “Secret / credential leak”. You do not need an account:
          anyone can report a published trace, and may leave an email address so that we can reach
          them about it. A leak report from the trace’s owner, or from a signed-in user with a
          reputation of at least 20, hides (quarantines) the trace immediately while it is reviewed.
          Other reports, including every report filed without signing in, go to a review queue,
          where leak reports are reviewed first. Reporting a leak in your own trace is never treated
          as spam, though a trace that a moderator removes no longer earns reputation from its
          votes.
        </li>
        <li>
          If you cannot use the Report button, or your request is about something other than a
          single trace, contact us as described under <a href="#contact">Contact</a>.
        </li>
      </ul>

      <h2 className="scroll-mt-24" id="how-we-use">
        9. How we use personal data
      </h2>
      <p>We use personal data to:</p>
      <ul>
        <li>create and run your account and sign you in;</li>
        <li>receive, process, store, index and display your traces and collections;</li>
        <li>publish what you choose to publish, and provide downloads and exports;</li>
        <li>run voting, reputation, ranking and search;</li>
        <li>
          provide Traces Code inference: forward requests to model providers, route sessions,
          enforce usage limits and show you your usage;
        </li>
        <li>grant, spend, expire and take back credit, and verify it against gateway records;</li>
        <li>
          moderate content, handle reports, enforce the <Link href="/terms">Terms</Link>, and
          prevent spam, abuse and fraud, including abuse of free inference and credit;
        </li>
        <li>keep the Service secure, including rate limiting and debugging failed uploads;</li>
        <li>answer your requests and exercise or defend legal claims; and</li>
        <li>comply with legal obligations.</li>
      </ul>
      <p>
        <strong>We do not</strong> sell personal data, share it for cross-context behavioural
        advertising, show ads, build advertising profiles, or send marketing. We do not use your
        drafts or other private content for anything other than providing the Service to you and
        moderation, abuse prevention, security, support and legal compliance. In particular, we do
        not use drafts to train machine-learning models. The gateway passes the content of Traces
        Code requests to the model provider and does not keep it, so we do not use it for anything
        else; what model providers may do with it is governed by their own terms (see{" "}
        <a href="#traces-code">section 6</a>).
      </p>
      <h3 className="scroll-mt-24" id="admin-access">
        Who can see what
      </h3>
      <p>
        Admins can see all traces, including drafts and quarantined or removed traces, and private
        collections. Admins are {LEGAL_OPERATOR} and anyone {LEGAL_OPERATOR} designates as an admin
        or moderator. They look at private content only where needed for moderation, abuse
        prevention, security, support or a legal requirement, and their moderation actions are
        recorded in the audit log. Admins can also see each user’s Traces Code usage records,
        limits, credit history and credit flags. Changes they make to limits, blocks and credit are
        recorded in the audit log.
      </p>
      <h3 className="scroll-mt-24" id="automated">
        Automated processing
      </h3>
      <p>Some decisions are made automatically:</p>
      <ul>
        <li>
          <strong>Reputation and vote weight.</strong> Your reputation comes from votes on your
          published traces (and falls by 50 if a trace is removed as spam), is recomputed nightly,
          and makes your votes count for more.
        </li>
        <li>
          <strong>Vote eligibility.</strong> You can vote once your GitHub account is at least 30
          days old and your traces.host account at least 72 hours old, and not on your own traces.
        </li>
        <li>
          <strong>Automatic quarantine.</strong> A leak report from a trace’s owner or a user with a
          reputation of at least 20 hides the trace until it is reviewed.
        </li>
        <li>
          <strong>Low-quality hiding.</strong> Traces rated below a quality threshold, once their
          votes reach a combined weight of at least five, are hidden from default listings.
        </li>
        <li>
          <strong>Rate limits</strong> temporarily refuse requests above set limits.
        </li>
        <li>
          <strong>Usage limits.</strong> The inference gateway refuses Traces Code requests when
          your usage limits are reached and you have no credit left, when an admin has blocked your
          inference access, or for everyone while total use is over a set cap. Your limits, and the
          credit you can earn, may be lower while your GitHub account is new or its age is unknown.
        </li>
        <li>
          <strong>Credit.</strong> Credit is granted, spent, expired and taken back automatically,
          under the rules in the <Link href="/terms#traces-code">Terms</Link>.
        </li>
        <li>
          <strong>Credit flags.</strong> The patterns described in{" "}
          <a href="#credit-abuse">section 6</a> raise a flag automatically. A flag only puts a case
          in front of an admin; it does not change your access, credit or account.
        </li>
      </ul>
      <p>
        These only affect how content is ranked, shown or moderated on traces.host, and how much
        free inference you can use. None of them produces legal effects or similarly significant
        effects on you. Removals and bans are decided by a person, as are decisions to limit or
        block inference or to revoke credit after a flag is reviewed. You can ask us to review any
        automated outcome through the <a href="#contact">contact route</a>.
      </p>

      <h2 className="scroll-mt-24" id="legal-bases">
        10. Legal bases (GDPR and UK GDPR)
      </h2>
      <p>If you are in the EU, the EEA or the UK, we rely on these legal bases:</p>
      <ul>
        <li>
          <strong>Contract</strong>: to provide the Service you signed up for under the{" "}
          <Link href="/terms">Terms</Link>, including your account, drafts, publishing, collections,
          votes, exports, CLI and Traces Code sign-in, Traces Code inference (including sending the
          content of each request to a model provider to generate the response), usage limits and
          credit.
        </li>
        <li>
          <strong>Legitimate interests</strong>, which we have balanced against your rights and
          freedoms:
          <ul>
            <li>
              keeping the Service secure and available, including rate limiting by IP address and
              debugging uploads;
            </li>
            <li>
              preventing spam, fake accounts, vote manipulation, abuse of free inference and ban
              evasion, including checking your GitHub account’s age and remembering the GitHub
              accounts of deleted banned accounts;
            </li>
            <li>moderating content, handling reports and enforcing the Terms;</li>
            <li>ranking content fairly through votes and reputation;</li>
            <li>
              keeping free inference sustainable and fair, including usage limits, routing sessions,
              and keeping usage records to monitor cost and capacity;
            </li>
            <li>
              preventing abuse and fraud involving free inference and credit, including recording
              credit events and automatically flagging patterns for review by an admin (see{" "}
              <a href="#credit-abuse">section 6</a>);
            </li>
            <li>
              keeping moderation, report and audit records to establish or defend legal claims,
              including keeping a removed trace on legal hold when a dispute or the law requires it;
            </li>
            <li>
              running an open, public library of coding-agent traces, which can involve hosting
              personal data about people other than the uploader. Redaction, the review step, the
              Report button and quarantine are there to protect those people.
            </li>
          </ul>
        </li>
        <li>
          <strong>Consent</strong>: making personal data about you public when you choose to publish
          a trace. You can withdraw this at any time by unpublishing or deleting the trace. This
          does not affect copies already taken, or processing before you withdrew. The CLI also only
          contacts Hugging Face after you agree to download a model.
        </li>
        <li>
          <strong>Legal obligation</strong>: responding to lawful requests from authorities,
          handling privacy requests and keeping records the law requires.
        </li>
      </ul>
      <p>
        You can object to processing based on legitimate interests (see{" "}
        <a href="#your-rights">Your rights</a>). Providing account data is needed to use the
        signed-in parts of the Service; without it we cannot create an account for you. Browsing
        published traces does not need an account.
      </p>

      <h2 className="scroll-mt-24" id="sharing">
        11. Who we share data with
      </h2>
      <h3 className="scroll-mt-24" id="processors">
        Service providers
      </h3>
      <table>
        <thead>
          <tr>
            <th>Provider</th>
            <th>What they do</th>
            <th>Data involved</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <ExternalLink href="https://clerk.com/legal/privacy">Clerk</ExternalLink>
            </td>
            <td>
              Sign-in, sessions and all credentials (sessions, OAuth tokens, API keys). We ask Clerk
              to verify tokens used with the API and CLI
            </td>
            <td>
              Your GitHub profile including email address, sign-in and session data, your IP address
              and browser details when you sign in
            </td>
          </tr>
          <tr>
            <td>
              <ExternalLink href="https://railway.com/legal/privacy">Railway</ExternalLink>
            </td>
            <td>
              Hosting, including the inference gateway, the Postgres database, file storage for
              traces and exports, our backups (see Backups), and logs
            </td>
            <td>
              All data the Service stores, request metadata in platform logs, and Traces Code
              requests and responses while the gateway passes them through
            </td>
          </tr>
          {OFFSITE_BACKUP_PROVIDER && OFFSITE_BACKUP_RETENTION ? (
            <tr>
              <td>{OFFSITE_BACKUP_PROVIDER}</td>
              <td>Off-site backup storage, so the Service can be recovered after a loss</td>
              <td>Copies of the database and stored files (see Backups)</td>
            </tr>
          ) : null}
          <tr>
            <td>
              Model providers chosen by our admins (OpenAI-compatible and Anthropic-compatible APIs)
            </td>
            <td>
              Generate responses to Traces Code requests. They process the content under their own
              terms and privacy policies and may keep it as those allow
            </td>
            <td>
              The content of each Traces Code request (prompts, conversation, code and file
              contents, tool output, images) and the response. The gateway does not add your
              username, account id or IP address
            </td>
          </tr>
          <tr>
            <td>The chat service our admins use for alerts (such as Discord or Slack)</td>
            <td>
              Receives alerts from our error tracker when a new error appears or one comes back
            </td>
            <td>
              The error’s type and first line of its message, the part of the Service and its
              version, and a link only our admins can open
            </td>
          </tr>
        </tbody>
      </table>
      <h3 className="scroll-mt-24" id="third-parties">
        Other third parties
      </h3>
      <ul>
        <li>
          <strong>
            <ExternalLink href="https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement">
              GitHub
            </ExternalLink>
          </strong>{" "}
          is the identity provider you sign in with. Our server also asks GitHub’s public API, by
          your GitHub numeric id, for your account’s creation date (and your username, if Clerk did
          not provide it). Your browser loads avatar images from{" "}
          <code>avatars.githubusercontent.com</code> and <code>img.clerk.com</code>, so those
          services see your IP address when you view pages with avatars.
        </li>
        <li>
          <strong>Hugging Face</strong> receives a download request from your machine if you agree
          to download a redaction model in the CLI (see <a href="#hugging-face">section 5</a>).
        </li>
        <li>
          <strong>The public</strong> sees what you publish (see <a href="#public">section 7</a>).
        </li>
        <li>
          <strong>Authorities and others where required by law</strong>, for example in response to
          a valid court order, or where needed to protect the rights, property or safety of you,
          other users, us or the public, or to investigate fraud or security issues.
        </li>
        <li>
          <strong>A successor</strong>, if the Service is transferred to another person or
          organisation. The successor would have to respect this notice for data collected under it,
          and we would announce the change on the site.
        </li>
      </ul>
      <p>We do not sell personal data and we do not share it with advertisers or data brokers.</p>

      <h2 className="scroll-mt-24" id="transfers">
        12. International transfers
      </h2>
      <p>
        traces.host is run from the United States. Our servers, database and file storage are hosted
        by Railway in its US East (Virginia) region, and Clerk is a US-based provider. If you use
        the Service from outside the US, your personal data is transferred to and processed in the
        United States, which may not offer the same level of protection as your country. Model
        providers that serve Traces Code requests may process them in the United States or in other
        countries, depending on the provider.
      </p>
      <p>
        Where the law requires it, we rely on appropriate safeguards for these transfers, such as
        the providers’ standard contractual clauses. You can ask us for more information through the{" "}
        <a href="#contact">contact route</a>.
      </p>

      <h2 className="scroll-mt-24" id="retention">
        13. How long we keep data
      </h2>
      <table>
        <thead>
          <tr>
            <th>Data</th>
            <th>Retention</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Account profile and Terms acceptance time</td>
            <td>Until you delete your account</td>
          </tr>
          <tr>
            <td>Drafts, published, unpublished and quarantined traces, with their files</td>
            <td>Until you delete the trace or your account</td>
          </tr>
          <tr>
            <td>Search index and first-prompt excerpt</td>
            <td>Same as the trace</td>
          </tr>
          <tr>
            <td>
              Superseded revisions after a re-upload, edit, manual redaction or cost recalculation
            </td>
            <td>
              Old files deleted when the new revision is stored, or at the latest by the next hourly
              cleanup
            </td>
          </tr>
          <tr>
            <td>Text you removed with Redact selection (encrypted)</td>
            <td>Same as the trace; deleted with a removed trace’s content</td>
          </tr>
          <tr>
            <td>Traces removed by a moderator</td>
            <td>
              Hidden from everyone including you. The content is kept for 90 days after removal (for
              appeals and disputes) and then deleted automatically; you can delete it sooner from
              the trace’s page. A record without the content (date, reason, statistics) stays until
              you delete your account. A trace on legal hold keeps its content until the hold is
              lifted
            </td>
          </tr>
          <tr>
            <td>Failed traces</td>
            <td>
              Content deleted when processing fails; the metadata record until account deletion
            </td>
          </tr>
          <tr>
            <td>Uploaded files from uploads that never completed or failed</td>
            <td>24 hours</td>
          </tr>
          <tr>
            <td>Placeholder traces for uploads that never completed</td>
            <td>24 hours</td>
          </tr>
          <tr>
            <td>Upload records (CLI version, size, hash, errors)</td>
            <td>30 days after creation</td>
          </tr>
          <tr>
            <td>Collections, items, members and likes</td>
            <td>
              Until deleted, or until you delete your account. Items you added to other people’s
              collections stay, without your name
            </td>
          </tr>
          <tr>
            <td>Votes</td>
            <td>
              Until you remove the vote, the trace is deleted, or you delete your account. A vote a
              moderator voided stays until the trace or your account is deleted
            </td>
          </tr>
          <tr>
            <td>Export zip files</td>
            <td>Deleted 24 hours after they are built</td>
          </tr>
          <tr>
            <td>Export records (requester, filters, manifest of trace ids)</td>
            <td>Until you delete your account, or the exported collection is deleted</td>
          </tr>
          <tr>
            <td>Single-trace download links</td>
            <td>Valid for 15 minutes</td>
          </tr>
          <tr>
            <td>Rate-limit records, including IP addresses</td>
            <td>Deleted after 7 days without activity</td>
          </tr>
          <tr>
            <td>CLI sign-in requests</td>
            <td>24 hours; sign-in codes are valid for 15 minutes</td>
          </tr>
          <tr>
            <td>Your reputation events</td>
            <td>Until you delete your account</td>
          </tr>
          <tr>
            <td>Content of Traces Code requests and responses</td>
            <td>Not stored by us. Model providers keep it as their own terms and policies allow</td>
          </tr>
          <tr>
            <td>Traces Code per-request usage records</td>
            <td>90 days</td>
          </tr>
          <tr>
            <td>Traces Code per-session token totals</td>
            <td>180 days after the session’s last request</td>
          </tr>
          <tr>
            <td>Traces Code sticky routing records</td>
            <td>Deleted after 7 days without use</td>
          </tr>
          <tr>
            <td>Usage windows, and limits or blocks an admin set for your account</td>
            <td>
              Until you delete your account (a usage window is replaced when a new one starts)
            </td>
          </tr>
          <tr>
            <td>
              Credit records (grants, spending, expiry, credit taken back, debt) and credit flags
            </td>
            <td>
              Until you delete your account, then deleted with it. Credit expires 30 days after it
              is granted (or later, if an admin grants it with a longer expiry), but the record of
              it stays. Admin reviews of flags follow the audit log rule below
            </td>
          </tr>
          <tr>
            <td>
              Email address left with a report filed without signing in, and the hash of the
              reporter’s IP address
            </td>
            <td>
              {REPORT_CONTACT_KEPT}. The IP hash is deleted within an hour after the report is
              resolved; the report itself is kept like other reports
            </td>
          </tr>
          <tr>
            <td>Reports, the admin audit log and other users’ reputation entries</td>
            <td>
              Indefinitely, for moderation, abuse prevention and legal records. When you delete your
              account, links to your account and identifying details such as your GitHub id are
              removed, but report text and other log details remain
            </td>
          </tr>
          <tr>
            <td>Record of a deleted banned account (GitHub numeric id, ban reason and date)</td>
            <td>Until an admin lifts the ban</td>
          </tr>
          <tr>
            <td>
              Backups of the database (including the error tracker’s) and of stored files, including
              traces
            </td>
            <td>
              Each database copy up to {BACKUP_DUMP_RETENTION}. A stored file deleted from the
              Service up to {BACKUP_DELETED_FILES_RETENTION} after the next daily backup. Longer
              only while backups are failing (see Backups)
            </td>
          </tr>
          {OFFSITE_BACKUP_PROVIDER && OFFSITE_BACKUP_RETENTION ? (
            <tr>
              <td>Off-site backup copies of the database and stored files</td>
              <td>Each copy is kept {OFFSITE_BACKUP_RETENTION}, then deleted</td>
            </tr>
          ) : null}
          <tr>
            <td>Error reports in our error tracker</td>
            <td>30 days after we receive them, then deleted automatically</td>
          </tr>
          <tr>
            <td>Hosting platform logs</td>
            <td>Under Railway’s own log retention</td>
          </tr>
          <tr>
            <td>Your sign-in account at Clerk</td>
            <td>Deleted when you delete your traces.host account, subject to Clerk’s own policy</td>
          </tr>
          <tr>
            <td>
              Data stored by the CLI or Traces Code on your machine, including Traces Code sessions
            </td>
            <td>Under your control; we cannot see or delete it</td>
          </tr>
        </tbody>
      </table>
      <h3 className="scroll-mt-24" id="account-deletion">
        What happens when you delete your account
      </h3>
      <p>
        Deleting your account in <Link href="/settings/account">Settings → Account</Link> is
        immediate and permanent; there is no grace period. The only exception is a trace on legal
        hold: while one of your traces is on hold, Settings → Account cannot delete your account,
        and you can ask us about it through the <a href="#contact">contact route</a>. Otherwise we
        delete your profile, all your traces in any state and their files, the votes you cast
        (affected traces are re-scored), your exports and exports of your collections, your
        collections with their items, members and likes, your memberships and likes, your upload and
        CLI and Traces Code sign-in records, your reputation events, and your Traces Code usage
        records, session totals, routing records, usage windows and limits, credit, debt, credit
        history and credit flags. Unused credit is lost. Exports that contain your traces stop
        working. We then delete your Clerk account, which ends your API keys, including the one
        Traces Code uses. If your Clerk account is deleted another way, the same deletion happens on
        traces.host, including traces on legal hold.
      </p>
      <p>What remains, without a link to you:</p>
      <ul>
        <li>reports you filed and reports about your traces;</li>
        <li>admin audit log entries, including reviews of credit flags;</li>
        <li>items you added to other people’s collections (your attribution is removed); and</li>
        <li>entries in other users’ reputation histories that relate to you.</li>
      </ul>
      <p>
        If your account was banned when you deleted it, we also keep your GitHub numeric id, the ban
        reason and the ban date, so that signing up again with the same GitHub account creates a
        banned account. If you sign up again, an admin can lift the ban, which deletes this record.
        Banned users can still delete their account in Settings → Account.
      </p>
      <p>
        Report details and log entries can still contain information that identifies you, for
        example a username written in a report. Copies of published traces that others downloaded or
        exported before deletion are outside our control.
      </p>
      <h3 className="scroll-mt-24" id="backups">
        Backups
      </h3>
      <p>
        Our hosting provider may keep backups of the database and storage. Deleted data can remain
        in those backups until they are overwritten or expire in the normal course.
      </p>
      <p>
        We also make our own backups every day, so the Service can be recovered if data is lost: a
        copy of the database, including our error tracker’s database, and a copy of the stored
        files, including traces. They are kept on a separate storage volume with the same hosting
        provider, Railway. Each database copy is kept for up to {BACKUP_DUMP_RETENTION}. When a file
        is deleted from the Service, the next daily backup moves it aside and keeps it for up to{" "}
        {BACKUP_DELETED_FILES_RETENTION}. So data you delete, including a deleted account, can
        remain in these backups for that long. If backups fail, older copies are kept until a backup
        succeeds again, so that at least one copy always exists. We use these backups only to
        recover the Service and to check that they can be restored.
      </p>
      {OFFSITE_BACKUP_PROVIDER && OFFSITE_BACKUP_RETENTION ? (
        <p>
          We also copy the database and stored files regularly to a separate storage provider,{" "}
          {OFFSITE_BACKUP_PROVIDER}, so the Service can be recovered if the originals are lost. Each
          copy is kept {OFFSITE_BACKUP_RETENTION} and then deleted, so data you delete, including a
          deleted account, can remain in these copies until they expire. We use them only to recover
          the Service.
        </p>
      ) : null}

      <h2 className="scroll-mt-24" id="security">
        14. Security
      </h2>
      <p>We protect personal data with measures appropriate to a small, free service, including:</p>
      <ul>
        <li>
          Clerk issues and stores all credentials: sessions, OAuth tokens and API keys. We never
          store credential secrets; during CLI sign-in we keep only the Clerk API key id, and only
          for as long as the sign-in request record exists.
        </li>
        <li>CLI sign-in device codes are stored only as hashes and expire quickly.</li>
        <li>
          Traces Code uses gateway tokens that expire after an hour and signs every request. The
          gateway does not store request content, and the API keys we use with model providers are
          stored encrypted.
        </li>
        <li>
          File storage is not publicly accessible. Uploads and downloads use short-lived presigned
          links.
        </li>
        <li>
          HTTPS everywhere, with HTTP Strict Transport Security, a strict Content Security Policy
          and other protective browser headers.
        </li>
        <li>
          Rate limits on CLI sign-in and on actions such as uploads, votes, reports and exports.
        </li>
        <li>
          Application logs that leave out request content and IP addresses, and redact file-storage
          links and credentials.
        </li>
        <li>Redaction on your machine before anything is uploaded.</li>
      </ul>
      <p>
        No system is completely secure, and we cannot guarantee the security of your data. If a
        personal data breach is likely to affect you, we will notify the relevant authorities and
        affected people where the law requires it. Because we do not hold account email addresses,
        we would do so by a notice on the site and in the GitHub repository, and through any other
        means available to us. To report a vulnerability, use{" "}
        <ExternalLink href={SECURITY_REPORT_URL}>
          GitHub’s private vulnerability reporting
        </ExternalLink>{" "}
        (see <a href="#contact">Contact</a>), never a public issue.
      </p>

      <h2 className="scroll-mt-24" id="cookies">
        15. Cookies and similar technologies
      </h2>
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Set by</th>
            <th>Purpose</th>
            <th>Duration</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Authentication and session cookies</td>
            <td>Clerk, on traces.host and on Clerk’s sign-in domain</td>
            <td>Keeping you signed in and protecting sign-in. Strictly necessary</td>
            <td>Set by Clerk; session-related</td>
          </tr>
          <tr>
            <td>
              <code>theme</code>
            </td>
            <td>traces.host</td>
            <td>
              Remembers your light or dark theme choice. Removed when you choose “system”. Only set
              if you change the theme
            </td>
            <td>1 year</td>
          </tr>
          <tr>
            <td>
              <code>__Host-errors_session</code>, <code>__Host-errors_login</code>
            </td>
            <td>Our error tracker, on its own domain (admins only)</td>
            <td>Keeping an admin signed in to the error tracker. Strictly necessary</td>
            <td>The session lifetime our admins set; 10 minutes for the sign-in cookie</td>
          </tr>
        </tbody>
      </table>
      <p>
        That is all. We use no analytics, advertising or third-party tracking cookies, no tracking
        pixels and no fingerprinting, and the site does not use your browser’s local storage. Your
        browser loads avatar images from <code>img.clerk.com</code> and{" "}
        <code>avatars.githubusercontent.com</code>; we load no external fonts, CDNs or analytics
        scripts.
      </p>
      <p>
        <strong>Do Not Track and Global Privacy Control.</strong> We do not track you across sites,
        sell personal data or share it for advertising, so there is nothing to opt out of. You get
        the same experience whether or not your browser sends these signals.
      </p>

      <h2 className="scroll-mt-24" id="your-rights">
        16. Your rights
      </h2>
      <h3 className="scroll-mt-24" id="gdpr-rights">
        If you are in the EU, the EEA or the UK
      </h3>
      <p>You have the right to:</p>
      <ul>
        <li>
          <strong>access</strong> your personal data and get a copy;
        </li>
        <li>
          <strong>rectification</strong> of inaccurate data;
        </li>
        <li>
          <strong>erasure</strong> of your data;
        </li>
        <li>
          <strong>restriction</strong> of processing in certain cases;
        </li>
        <li>
          <strong>data portability</strong>: receive data you gave us in a machine-readable format;
        </li>
        <li>
          <strong>object</strong> to processing based on legitimate interests;
        </li>
        <li>
          <strong>withdraw consent</strong> at any time, without affecting earlier processing; and
        </li>
        <li>
          <strong>complain to a supervisory authority</strong>, in particular where you live or
          work: in the UK the{" "}
          <ExternalLink href="https://ico.org.uk/">Information Commissioner’s Office</ExternalLink>,
          in the EU or EEA your{" "}
          <ExternalLink href="https://www.edpb.europa.eu/about-edpb/about-edpb/members_en">
            national data protection authority
          </ExternalLink>
          . We would appreciate the chance to resolve your concern first.
        </li>
      </ul>
      <h3 className="scroll-mt-24" id="us-rights">
        If you are in the United States
      </h3>
      <p>Depending on your state of residence, you may have the right to:</p>
      <ul>
        <li>
          <strong>know</strong> what personal data we have collected about you, its sources, why we
          use it and who we disclose it to, and get a copy;
        </li>
        <li>
          <strong>delete</strong> personal data we collected from you;
        </li>
        <li>
          <strong>correct</strong> inaccurate personal data;
        </li>
        <li>
          <strong>opt out</strong> of the sale or sharing of personal data, targeted advertising and
          profiling in furtherance of decisions that produce legal or similarly significant effects.
          We do none of these, so there is nothing to opt out of;
        </li>
        <li>
          <strong>not be discriminated against</strong> for exercising your rights; and
        </li>
        <li>
          <strong>appeal</strong> our decision on your request.
        </li>
      </ul>
      <p>
        Some of these laws may not apply to a service of our size. We describe our practices in this
        format anyway so that you can see them clearly. In the past 12 months we have collected the
        categories below, from the sources and for the purposes described in{" "}
        <a href="#what-we-collect">section 4</a>, and disclosed them to the service providers in{" "}
        <a href="#sharing">section 11</a> for business purposes. We have not sold or shared any of
        it for cross-context behavioural advertising, and we do not knowingly collect data from
        anyone under 18.
      </p>
      <ul>
        <li>
          <strong>Identifiers</strong>: GitHub id, username, display name, Clerk user id, IP
          address, and the email address someone reporting a trace without an account chooses to
          leave.
        </li>
        <li>
          <strong>Internet or other electronic network activity</strong>: votes, likes, reports,
          collections, exports, upload metadata, CLI and Traces Code versions and user agent, Traces
          Code usage records, credit records and credit flags.
        </li>
        <li>
          <strong>Content you provide</strong>: traces and collection text, which may contain other
          categories of personal data if you include them. The content of Traces Code requests
          passes through our gateway to model providers but is not stored by us.
        </li>
        <li>
          <strong>Account credentials</strong>, which are handled and stored by Clerk. We do not use
          any sensitive personal data to infer characteristics about you.
        </li>
      </ul>
      <h3 className="scroll-mt-24" id="exercising-rights">
        How to exercise your rights
      </h3>
      <p>Many requests can be handled immediately, yourself:</p>
      <ul>
        <li>
          <strong>Delete or change traces</strong>: edit, redact, unpublish or delete them from the
          trace page or your drafts.
        </li>
        <li>
          <strong>Delete your account</strong>: in{" "}
          <Link href="/settings/account">Settings → Account</Link>.
        </li>
        <li>
          <strong>Revoke CLI, Traces Code and API access</strong>: in{" "}
          <Link href="/settings/tokens">Settings → Tokens</Link>.
        </li>
        <li>
          <strong>See your Traces Code usage and credit</strong>: in{" "}
          <Link href="/settings/usage">Settings → Usage</Link>.
        </li>
        <li>
          <strong>Get a copy of your traces</strong>: download any of your traces, including drafts,
          from the trace page or the API.
        </li>
        <li>
          <strong>Correct your name, username or avatar</strong>: these come from your GitHub
          profile. Change them on GitHub and they update here when Clerk next syncs your profile,
          for example when you sign in again.
        </li>
      </ul>
      <p>
        For anything else, including access requests, objections, the credit flags about your
        account or a copy of other account data, use the <a href="#contact">contact route</a>. We
        verify requests by confirming they come from the GitHub account linked to your traces.host
        account; if you are not a user, we may ask for information needed to find the data you are
        asking about. You can use an authorised agent; we may ask for proof of their authority and
        for you to confirm the request yourself.
      </p>
      <p>
        We respond within one month under the GDPR and UK GDPR, or within 45 days under US state
        laws. These periods can be extended where the law allows, and we will tell you if they are.
        If we decline your request we will explain why. To appeal, reply in the same conversation
        and ask for a review; if you are unhappy with the outcome you can contact your state
        attorney general or data protection authority.
      </p>
      <p>
        <strong>Limits.</strong> Published traces are dedicated to the public domain under CC0.
        Deleting a trace removes it from traces.host, but we cannot delete, correct or recall copies
        that others downloaded or exported before that. We may also keep some data where the law
        allows, for example moderation records needed to establish or defend legal claims.
      </p>

      <h2 className="scroll-mt-24" id="children">
        17. Children
      </h2>
      <p>
        traces.host is only for people aged 18 or over, and we do not knowingly collect personal
        data from anyone under 18. If we learn that an account belongs to someone under 18, we will
        delete it. If you believe a child is using the Service, please{" "}
        <a href="#contact">contact us</a>.
      </p>

      <h2 className="scroll-mt-24" id="changes">
        18. Changes to this notice
      </h2>
      <p>
        We may update this notice as the Service or the law changes. The date at the top shows when
        it last changed. If we make a material change, we will announce it on the site before it
        takes effect where practical, and the previous versions remain available in the public
        GitHub repository’s history.
      </p>

      <h2 className="scroll-mt-24" id="contact">
        19. Contact
      </h2>
      <p>Which route to use depends on what you need:</p>
      <ul>
        <li>
          <strong>Leaked personal data or secrets in a trace</strong>: use the <em>Report</em>{" "}
          button on that trace (see <a href="#personal-data-in-traces">section 8</a>). You do not
          need an account, and you may leave an email address so that we can reach you about it.
        </li>
        <li>
          <strong>A security vulnerability</strong>: report it privately through{" "}
          <ExternalLink href={SECURITY_REPORT_URL}>
            GitHub’s private vulnerability reporting
          </ExternalLink>{" "}
          (it needs a free GitHub account). Only we can see these reports. Never report a
          vulnerability in a public issue.
        </li>
        <li>
          <strong>Everything else</strong>, including access, erasure and other privacy requests:
          the{" "}
          <ExternalLink href={LEGAL_CONTACT_URL}>traces.host issue tracker on GitHub</ExternalLink>.
          Opening an issue requires a free GitHub account. <strong>Issues are public</strong>, so do
          not put personal or sensitive details in them. For anything private, open an issue that
          says only the type of request, for example “Privacy request”, and we will follow up
          privately to continue.
          {LEGAL_EMAIL ? (
            <>
              {" "}
              You can also email <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.
            </>
          ) : null}
        </li>
        <li>
          <strong>Your account and access</strong>:{" "}
          <Link href="/settings/account">Settings → Account</Link> and{" "}
          <Link href="/settings/tokens">Settings → Tokens</Link>.
        </li>
      </ul>
      <p>
        See also the <Link href="/terms">Terms of Service</Link> and the{" "}
        <Link href="/disclaimer">Disclaimer</Link>.
      </p>
    </LegalPage>
  );
}
