import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import {
  DMCA_AGENT,
  LEGAL_CONTACT_URL,
  LEGAL_EMAIL,
  LEGAL_LAST_UPDATED,
  LEGAL_OPERATOR,
  LegalPage,
  SECURITY_REPORT_URL,
} from "@/components/legal-page";

export const metadata: Metadata = {
  title: "Terms of Service",
  description:
    "The agreement for using traces.host, its REST API, CLI and the Traces Code agent: accounts, your content, the CC0 dedication for published traces, free inference and credit, acceptable use, moderation, copyright complaints, liability and governing law.",
};

/** The public source repository (the contact URL is its issue tracker). */
const REPO_URL = LEGAL_CONTACT_URL.replace(/\/issues\/?$/, "");
const CC0_URL = "https://creativecommons.org/publicdomain/zero/1.0/legalcode";

/** Section order drives both the numbering of the headings and the table of contents. */
const SECTIONS = [
  { id: "acceptance", title: "Agreement to these Terms" },
  { id: "who-we-are", title: "Who we are" },
  { id: "definitions", title: "Definitions" },
  { id: "eligibility", title: "Eligibility" },
  { id: "accounts", title: "Your account and credentials" },
  { id: "cli", title: "The CLI and local processing" },
  { id: "traces-code", title: "Traces Code, free inference and credit" },
  { id: "your-content", title: "Your content" },
  { id: "publishing-cc0", title: "Publishing and the CC0 dedication" },
  { id: "draft-review", title: "Draft review and redaction" },
  { id: "acceptable-use", title: "Acceptable use" },
  { id: "using-traces", title: "Using traces from the library" },
  { id: "community", title: "Votes, reputation and collections" },
  { id: "moderation", title: "Reports, moderation and removal" },
  { id: "copyright", title: "Copyright complaints" },
  { id: "privacy", title: "Privacy" },
  { id: "third-party-services", title: "Third-party services" },
  { id: "api", title: "API use, limits and client versions" },
  { id: "service-changes", title: "Changes to and availability of the Service" },
  { id: "termination", title: "Suspension, termination and bans" },
  { id: "account-deletion", title: "Deleting your account" },
  { id: "warranties", title: "Disclaimer of warranties" },
  { id: "liability", title: "Limitation of liability" },
  { id: "indemnity", title: "Indemnity" },
  { id: "governing-law", title: "Governing law and courts" },
  { id: "export-control", title: "Export control and sanctions" },
  { id: "changes", title: "Changes to these Terms" },
  { id: "general", title: "General" },
  { id: "contact", title: "Contact" },
] as const;

type SectionId = (typeof SECTIONS)[number]["id"];

function sectionNumber(id: SectionId): number {
  return SECTIONS.findIndex((s) => s.id === id) + 1;
}

/** Numbered section heading with an anchor id. */
function Section({ id }: { id: SectionId }) {
  const title = SECTIONS.find((s) => s.id === id)?.title;
  return (
    <h2 id={id} className="scroll-mt-24">
      {sectionNumber(id)}. {title}
    </h2>
  );
}

/** In-page cross-reference, rendered as “section N”. */
function See({ id }: { id: SectionId }) {
  return <Link href={`#${id}`}>section {sectionNumber(id)}</Link>;
}

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service">
      <p>
        These Terms of Service (the “Terms”) are an agreement between you and {LEGAL_OPERATOR}, the
        individual who operates traces.host (“we”, “us”, “our”). They govern your use of traces.host
        (the “Service”): the website at traces.host, the REST API, the <code>traces</code>{" "}
        command-line tool published on npm as <code>@traces-host/cli</code>, and the Traces Code
        coding agent together with the inference gateway it uses.
      </p>
      <p>
        The <Link href="/disclaimer">Disclaimer</Link> is part of this agreement. Please also read
        the <Link href="/privacy">Privacy notice</Link>, which explains how we handle personal data.
      </p>
      <p>
        <strong>Key points.</strong> This summary is for convenience only; the full Terms below
        apply.
      </p>
      <ul>
        <li>You must be at least 18.</li>
        <li>
          Uploads are redacted on your computer and start as private drafts unless you choose to
          publish at upload time. Redaction can miss things, so you must review every trace before
          you publish it.
        </li>
        <li>
          Publishing a trace dedicates it to the public domain under CC0. Copies that others have
          already downloaded cannot be recalled.
        </li>
        <li>
          Only upload what you have the right to share. Never upload secrets or other people’s
          personal data.
        </li>
        <li>
          Traces Code gets free model access through our inference gateway, within usage limits we
          can change at any time. What it sends goes to third-party model providers without
          redaction. You are responsible for the code it writes and the commands it runs.
        </li>
        <li>
          Publishing a Traces Code trace can earn usage credit. Credit has no cash value, expires,
          and is partly or fully taken back if you unpublish or delete the trace or it is removed.
        </li>
        <li>
          The Service is free and provided as is, without warranties. To the extent the law allows,
          our total liability to you is limited to US$50.
        </li>
        <li>Oklahoma law and Oklahoma courts govern disputes.</li>
      </ul>

      <p id="contents">
        <strong>Contents</strong>
      </p>
      <nav aria-labelledby="contents">
        <ol className="sm:columns-2 sm:gap-x-10">
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <Link href={`#${s.id}`}>{s.title}</Link>
            </li>
          ))}
        </ol>
      </nav>

      <Section id="acceptance" />
      <p>You accept these Terms when you first do any of the following:</p>
      <ul>
        <li>create an account or sign in, including from the CLI or Traces Code;</li>
        <li>
          accept these Terms and the Disclaimer in{" "}
          <Link href="/settings/account">Settings → Account</Link> or when the CLI asks you to; or
        </li>
        <li>
          otherwise use the Service, including browsing the website, calling the API, using the CLI
          to upload or download traces, or using Traces Code with the inference gateway.
        </li>
      </ul>
      <p>
        If you do not agree to these Terms, do not use the Service.{" "}
        <strong>
          Before you publish, you must accept the current version of these Terms and the Disclaimer
        </strong>
        , in Settings → Account or when the CLI asks you to. The disclaimer the CLI shows before
        your first upload, and the CC0 confirmation you give each time you publish, are additional
        confirmations; they do not replace these Terms.
      </p>

      <Section id="who-we-are" />
      <p>
        The Service is operated by {LEGAL_OPERATOR}, an individual, not a company. In these Terms,
        “we” means {LEGAL_OPERATOR}. When we take moderation or administrative actions, “we” also
        includes the admins and moderators {LEGAL_OPERATOR} appoints, who act on our behalf.
      </p>
      <p>
        The Service is free, including Traces Code inference. We do not charge fees, show
        advertising, or sell personal data.
      </p>
      <p>
        The source code of the Service and the CLI is published at{" "}
        <External href={REPO_URL}>{REPO_URL.replace(/^https:\/\//, "")}</External> under the MIT
        License. Our changes to OpenCode that make up Traces Code are published in the same
        repository; OpenCode itself is licensed by its authors under its own licence. People who
        contribute to that code, including OpenCode’s authors, are not parties to these Terms and
        are not responsible for operating the Service.
      </p>

      <Section id="definitions" />
      <ul>
        <li>
          <strong>Service</strong>: the traces.host website, the REST API, the inference gateway,
          the CLI and Traces Code when they connect to them, and everything we host through them.
        </li>
        <li>
          <strong>CLI</strong>: the <code>traces</code> command-line tool (
          <code>@traces-host/cli</code>), including its local redaction tools.
        </li>
        <li>
          <strong>Traces Code</strong>: the open-source coding agent, based on OpenCode, that we
          publish and that uses the inference gateway for model access.
        </li>
        <li>
          <strong>Inference gateway</strong>: our service that receives model requests from Traces
          Code, forwards them to model providers and returns their responses.
        </li>
        <li>
          <strong>Model providers</strong>: the third-party AI model services, reached through
          OpenAI-compatible or Anthropic-compatible APIs, that Admins choose to serve Traces Code
          requests.
        </li>
        <li>
          <strong>Credit</strong>: usage credit for Traces Code inference that you can earn by
          publishing Traces Code traces, as described in <See id="traces-code" />.
        </li>
        <li>
          <strong>API</strong>: the REST API under <code>/api/v1</code>.
        </li>
        <li>
          <strong>Account</strong>: your traces.host account, created when you sign in with GitHub.
        </li>
        <li>
          <strong>Trace</strong>: a record of a coding-agent session, converted to the traces.host
          format, together with its title, description, tags and other metadata.
        </li>
        <li>
          <strong>Draft</strong>: a trace you have uploaded but not published. Drafts are visible
          only to you and to admins.
        </li>
        <li>
          <strong>Published trace</strong>: a trace you have published. Published traces are public.
        </li>
        <li>
          <strong>Collection</strong>: a named, public or private list of published traces, with its
          own title, description, README, tags and notes.
        </li>
        <li>
          <strong>Library</strong>: the published traces and public collections that the Service
          makes available to everyone.
        </li>
        <li>
          <strong>Content</strong>: anything submitted to the Service, including traces, titles,
          descriptions, tags, collection text and notes, reports, and profile information.{" "}
          <strong>Your Content</strong> is Content you submit.
        </li>
        <li>
          <strong>Admins</strong>: {LEGAL_OPERATOR} and anyone {LEGAL_OPERATOR} appoints as an admin
          or moderator.
        </li>
        <li>
          <strong>CC0</strong>: the{" "}
          <External href={CC0_URL}>Creative Commons CC0 1.0 Universal</External> public domain
          dedication.
        </li>
        <li>
          <strong>Including</strong> means “including without limitation”.
        </li>
      </ul>

      <Section id="eligibility" />
      <p>To use the Service, you must:</p>
      <ul>
        <li>be at least 18 years old;</li>
        <li>be able to form a binding contract;</li>
        <li>
          not be barred from using the Service under any applicable law, including the sanctions
          rules in <See id="export-control" />; and
        </li>
        <li>
          not have been banned from the Service, or had an account terminated by us, unless we have
          agreed in writing that you may return.
        </li>
      </ul>
      <p>
        The Service is not directed at anyone under 18. If we learn that an account belongs to
        someone under 18, we will delete it.
      </p>

      <Section id="accounts" />
      <h3>Signing in</h3>
      <p>
        You sign in with your GitHub account, through our authentication provider, Clerk. When you
        do, GitHub and Clerk share basic profile information with us, such as your GitHub username,
        name and avatar, as described in the <Link href="/privacy">Privacy notice</Link>.
      </p>
      <p>
        Your public username is normally your GitHub username. We may assign or change a username if
        it conflicts with another account, or if it impersonates someone or infringes their rights.
        Your username, display name and avatar appear on your public profile and next to your
        published traces and collections. If you lose access to your GitHub account, you may lose
        access to your traces.host account.
      </p>
      <h3>API keys and CLI sessions</h3>
      <ul>
        <li>
          You can create API keys in <Link href="/settings/tokens">Settings → Tokens</Link>. A key
          is shown only once.
        </li>
        <li>
          When you log in from the CLI or Traces Code, you approve the login in your browser and an
          API key is created for that client, named “traces CLI” or “Traces Code” followed by the
          sign-in code. It does not expire until you revoke it in Settings → Tokens. The CLI stores
          it on your computer, in your operating system’s keychain where available; Traces Code
          stores it in its own credential store on your computer. If the Service uses OAuth
          device-grant sign-in for the CLI instead, the CLI gets short-lived tokens, which{" "}
          <code>traces logout</code> revokes.
        </li>
        <li>
          Treat API keys like passwords. Do not share them, commit them to code, or include them in
          traces. If a key may have been exposed, revoke it immediately.
        </li>
        <li>We may revoke keys or end sessions to protect you or the Service.</li>
      </ul>
      <h3>Your responsibility</h3>
      <p>
        You are responsible for all activity under your account and credentials, including activity
        by scripts, tools or AI agents you allow to run the CLI, call the API or use Traces Code.
        Your account is personal: do not sell, transfer or share it. If you believe someone has used
        your account without permission, revoke your keys and tell us using the route in{" "}
        <See id="contact" />.
      </p>

      <Section id="cli" />
      <ul>
        <li>
          <strong>It runs on your computer.</strong> The CLI reads session files that supported
          coding agents (currently Claude Code, Codex, Pi, OpenCode, Gemini CLI and Traces Code)
          store on your computer. It reads these files and does not modify them. The list of
          supported agents may change.
        </li>
        <li>
          <strong>It redacts locally.</strong> The CLI converts each session to the traces.host
          format and redacts it on your computer. Only the redacted, compressed copy is uploaded;
          your raw session files never leave your computer. See{" "}
          <Link href="/docs/redaction">how redaction works</Link>.
        </li>
        <li>
          <strong>It asks before publishing.</strong> The CLI shows a disclaimer before your first
          upload and asks you to confirm before it publishes. Options such as <code>--yes</code> and{" "}
          <code>--publish</code> skip those prompts or publish straight away. When you use them, you
          give the same confirmations as if you had answered the prompts yourself.
        </li>
        <li>
          <strong>Local files are yours.</strong> The CLI keeps its configuration, credentials,
          upload records and caches on your computer. We have no access to them. You are responsible
          for the security of your computer.
        </li>
        <li>
          <strong>No telemetry.</strong> The CLI does not send analytics, crash reports or usage
          data. It talks only to the Service, to the storage addresses the Service gives it for
          uploads and downloads, to Clerk for some sign-in methods, and to Hugging Face if you
          choose to download a model.
        </li>
        <li>
          <strong>Optional models.</strong> The CLI can download optional named-entity recognition
          models from Hugging Face to improve redaction. It only does so after asking you. The
          download is subject to Hugging Face’s terms, and each model is licensed under the licence
          on its model card, not by us. You are responsible for complying with those licences.
          Models can be large (up to about 1 GB).
        </li>
        <li>
          <strong>Open-source licence.</strong> The CLI’s source code is released under the{" "}
          <External href={`${REPO_URL}/blob/main/LICENSE`}>MIT License</External>, which governs
          your rights to use, copy, modify and distribute that code. Third-party components keep
          their own licences, listed in{" "}
          <External href={`${REPO_URL}/blob/main/THIRD_PARTY_NOTICES.md`}>
            THIRD_PARTY_NOTICES.md
          </External>
          . These Terms govern your use of the hosted Service, whichever client you use to connect
          to it.
        </li>
        <li>
          <strong>Modified and third-party clients.</strong> You may connect to the API with a
          modified or independent client, but you must follow these Terms and must not misrepresent
          the client or its version. The server does not re-scan uploads, so if your client does not
          redact as the official CLI does, you alone are responsible for what it uploads.
        </li>
      </ul>

      <Section id="traces-code" />
      <h3>What Traces Code is</h3>
      <ul>
        <li>
          Traces Code is a coding agent that runs on your computer. To use it, you sign in with your
          traces.host account, which creates an API key as described in <See id="accounts" />.
        </li>
        <li>
          Its source code is open; <See id="who-we-are" /> describes the licences. These Terms
          govern your use of the inference gateway and the rest of the Service, not your rights in
          that source code.
        </li>
        <li>
          Traces Code does not upload your sessions by itself. To share one, upload it with the CLI
          (<See id="cli" />
          ), either yourself or by asking Traces Code to run your installed CLI with{" "}
          <code>/traces upload</code> or <code>/traces publish</code>. The rules in{" "}
          <See id="publishing-cc0" /> and <See id="draft-review" /> then apply, as for any other
          agent.
        </li>
      </ul>
      <h3>Free inference</h3>
      <ul>
        <li>
          Through the inference gateway, we give you access to AI models at no charge; we pay the
          model providers. Free inference gives you no right to any amount of use, to any particular
          model, or to any level of quality or availability.
        </li>
        <li>
          We may change the models and model providers offered, change limits, and suspend, limit or
          end free inference, for everyone or for your account, at any time and with or without
          notice.
        </li>
        <li>
          The gateway is not a public API. Its protocol is undocumented and may change at any time,
          and older versions of Traces Code may stop working until you update.
        </li>
      </ul>
      <h3>Usage limits</h3>
      <p>
        Your use is subject to a 5-hour and a weekly usage limit, measured in US dollars of model
        cost at the prices we set for each model. Each window starts with the first request that
        counts against it after the previous window ended. When a limit is reached, requests are
        refused until that window ends, unless you have credit. Admins set the limits and may change
        them at any time, set different limits for individual accounts or for new accounts, or block
        an account from inference. We may pause free inference for everyone while total use is over
        a cap we set. If a request ends before the model provider reports its token counts, we count
        an estimate. Other limits may also apply, such as how many requests you can make at once.
        You can see your usage in <Link href="/settings/usage">Settings → Usage</Link>.
      </p>
      <h3>Rules for using the gateway</h3>
      <p>
        In addition to the rules in <See id="acceptable-use" />, you must not:
      </p>
      <ul>
        <li>
          use the inference gateway other than through Traces Code, or through another client that
          uses the gateway’s protocol in good faith in the same way, such as your own modified build
          of Traces Code;
        </li>
        <li>
          extract, share, publish or sell your API key, gateway tokens or request-signing secrets,
          let anyone else use your inference access, or resell or otherwise provide access to the
          gateway or its models to others, including as part of a product or service;
        </li>
        <li>
          circumvent or try to circumvent usage limits, blocks or client version checks, for example
          by using several accounts or misrepresenting your client or its version;
        </li>
        <li>
          generate usage automatically or in bulk other than for your own genuine work, for example
          by running the agent in a loop to consume inference or to produce sessions for credit;
        </li>
        <li>
          send content you do not have the right to share with third parties, or content or requests
          that breach the usage policies of the model providers serving your requests;
        </li>
        <li>use the models or their output to break the law or infringe anyone’s rights; or</li>
        <li>
          probe, overload or attack the gateway, or try to obtain the credentials we use with model
          providers.
        </li>
      </ul>
      <h3>Your responsibility for what the agent does</h3>
      <ul>
        <li>
          Traces Code runs on your computer with your permissions. It can read and change files, run
          commands and contact other services.{" "}
          <strong>
            You are responsible for the code it writes, the commands it runs and anything else it
            does on your systems, and for the consequences
          </strong>
          , including lost or damaged data, exposed secrets and costs. Review what it does, and use
          version control, backups and isolated environments where appropriate.
        </li>
        <li>
          <strong>Model output may be wrong</strong>, incomplete, insecure or outdated, and may
          resemble existing material, including code under licences you would have to follow. Review
          it before you rely on it, run it or publish it. Output is generated by the models, not
          written or checked by us, and is not advice from us.
        </li>
        <li>
          We do not claim ownership of model output. Whether it is protected by copyright, and who
          owns it, depends on the law.
        </li>
      </ul>
      <h3>Model providers</h3>
      <ul>
        <li>
          The content of every request Traces Code sends, including your prompts, code, file
          contents and tool output, goes through the inference gateway to a model provider chosen by
          Admins, which processes it to generate the response.{" "}
          <strong>These requests are not redacted.</strong> The gateway does not store the content
          of requests or responses.
        </li>
        <li>
          Model providers process this content under their own terms and privacy policies, which we
          do not control, and may keep it as those allow. Do not use Traces Code on code, data or
          other material you are not allowed to share with third parties, such as an employer’s or
          client’s confidential information or other people’s personal data.
        </li>
        <li>
          The <Link href="/privacy#traces-code">Privacy notice</Link> explains what the gateway
          records.
        </li>
      </ul>
      <h3>Credit for published Traces Code traces</h3>
      <ul>
        <li>
          <strong>Earning.</strong> When you publish a Traces Code trace, you may earn credit at a
          rate per million input and output tokens that Admins set. Credit is only earned for tokens
          our gateway verifiably served to your account for that session: we compare the token
          counts in the trace with the gateway’s records for the session and count the lower of the
          two. Traces from other agents, sessions served to other accounts, and sessions for which
          we no longer hold gateway records earn nothing. A session never earns more in total than
          its counted tokens are worth at the current rate: publishing an update earns only the
          difference, and republishing or uploading the session again earns nothing more. Accounts
          whose GitHub account is younger than an age Admins set, or whose age we don’t know, may
          earn a reduced share of that credit or none. Estimated token counts never earn credit.
        </li>
        <li>
          <strong>Using.</strong> Credit is spent on Traces Code inference before your regular usage
          limits. Credit expires 30 days after it is granted, unless we tell you otherwise when we
          grant it.
        </li>
        <li>
          <strong>No value.</strong> Credit has no cash value. It is not your property, cannot be
          transferred, sold or exchanged for money or anything else, and is not replaced if it
          expires, is taken back, or ends when your account is deleted or credit is discontinued.
        </li>
        <li>
          <strong>Taking credit back.</strong> If you unpublish a credited trace, we take back 5% of
          the credit that session earned, each time you unpublish it. If you delete it, we take back
          50%. If an Admin removes it, we take back all of it. In total, we never take back more
          than the session earned.
        </li>
        <li>
          <strong>Debt.</strong> Credit taken back comes out of your remaining credit. If that is
          not enough, the difference is recorded as debt, and future credit repays the debt before
          you can use it. Debt is not a debt of money; it is only repaid from future credit. Debt
          that stays unchanged for 15 days is cancelled automatically, and we may adjust or cancel
          debt at our discretion.
        </li>
        <li>
          <strong>Revocation.</strong> We may refuse to grant credit, or revoke credit, if we
          reasonably believe it was obtained through abuse, fraud, manipulated or fabricated
          sessions, or a breach of these Terms.
        </li>
        <li>
          <strong>Changes.</strong> We may change the earning rate, set or change caps on how much
          credit can be earned or held, change these rules, or discontinue credit, at any time.
        </li>
        <li>
          <strong>Monitoring.</strong> We record credit activity and automatically flag patterns
          that may indicate abuse for review by Admins, as described in the{" "}
          <Link href="/privacy#credit-abuse">Privacy notice</Link>.
        </li>
      </ul>
      <h3>Suspending inference access</h3>
      <p>
        We may limit, suspend or block your access to the inference gateway, revoke credit, or
        revoke the API key Traces Code uses, at any time and with or without notice, if we
        reasonably believe you have broken these Terms, if this is needed to protect the Service,
        model providers, other users or us, if the law requires it, or if we change or end free
        inference. To the extent the law allows, we may also do so for any other reason. This does
        not by itself affect the rest of your account. <See id="termination" /> also applies.
      </p>

      <Section id="your-content" />
      <h3>You keep ownership</h3>
      <p>
        Apart from the public domain dedication you make when you publish, described in{" "}
        <See id="publishing-cc0" />, you keep whatever rights you have in Your Content. We do not
        claim ownership of it.
      </p>
      <h3>The licence you give us</h3>
      <p>
        You grant us a worldwide, non-exclusive, royalty-free licence to host, store, copy, process,
        transform, index and display Your Content, for the purposes of:
      </p>
      <ul>
        <li>
          operating and providing the Service to you, including compressing, indexing and searching
          content, generating excerpts and statistics, and applying redactions you request;
        </li>
        <li>
          showing your drafts and private collections to you, your collection contributors and
          Admins;
        </li>
        <li>moderation, security, abuse prevention and enforcing these Terms; and</li>
        <li>complying with the law.</li>
      </ul>
      <p>
        We may let the service providers that host and run the Service exercise this licence on our
        behalf, including model providers processing Traces Code requests. This licence covers
        drafts, private collections, reports and all other Content, and lasts for as long as we hold
        the Content, including any retention described in the{" "}
        <Link href="/privacy#retention">Privacy notice</Link>. For published traces and public
        collection text, the CC0 dedication in <See id="publishing-cc0" /> gives us and everyone
        else broader rights.
      </p>
      <p>
        We do not make your drafts public, and we do not sell Your Content. Only you and Admins can
        see your drafts.
      </p>
      <h3>Your promises about your content</h3>
      <p>For everything you upload or publish, you confirm that:</p>
      <ul>
        <li>
          you own it, or you have every right, licence and permission needed to upload it and, if
          you publish it, to dedicate it to the public domain under CC0;
        </li>
        <li>
          if it comes from work for an employer or client, or contains their code, data or
          confidential information, they have allowed you to upload and publish it, and doing so
          does not breach any employment contract, confidentiality agreement or other obligation;
        </li>
        <li>
          it contains no secrets: no API keys, tokens, passwords, private keys, session cookies,
          connection strings or other credentials, whether yours or anyone else’s;
        </li>
        <li>
          it contains no personal data about other people, apart from incidental information that is
          already lawfully public (such as an open-source author’s name in a licence header);
        </li>
        <li>
          you understand that any personal data about yourself that you publish becomes public and
          is dedicated under CC0;
        </li>
        <li>
          uploading and publishing it does not breach the terms of your coding-agent provider or any
          other agreement you are bound by, and does not infringe anyone’s copyright, trade secrets,
          privacy, publicity or other rights; and
        </li>
        <li>
          it complies with the acceptable use rules in <See id="acceptable-use" />.
        </li>
      </ul>
      <h3>AI-generated content</h3>
      <p>
        Traces contain output from AI models. Whether that output is protected by copyright, and who
        owns it, depends on the law and on your coding-agent provider’s terms. You dedicate whatever
        rights you have in it. You are responsible for checking that your provider’s terms let you
        share it.
      </p>
      <h3>We do not pre-screen content</h3>
      <p>
        We are not obliged to review Content before or after it appears on the Service, and we are
        not responsible for Content that users submit.
      </p>

      <Section id="publishing-cc0" />
      <h3>How you publish</h3>
      <p>You publish a trace by:</p>
      <ul>
        <li>clicking Publish on a draft and ticking the CC0 confirmation;</li>
        <li>
          calling the API’s publish endpoint with <code>acceptCc0: true</code>; or
        </li>
        <li>
          confirming publication in the CLI, or running <code>traces upload --publish</code>, which
          publishes the trace as soon as the upload finishes and skips draft review on the website.
        </li>
      </ul>
      <p>
        Each of these is your explicit acceptance of the CC0 dedication for that trace. Quarantined
        traces, and traces that fail the server’s verification checks, cannot be published.
      </p>
      <h3>What “published” means</h3>
      <p>
        A published trace is public. Anyone can view and download it without an account, search
        engines can index it, and signed-in users can include it in bulk exports. Anyone may use it
        for any purpose, including training machine-learning models. It is shown with your username,
        avatar and reputation.
      </p>
      <h3>The CC0 dedication</h3>
      <p>
        When you publish a trace, you dedicate it to the public domain under{" "}
        <External href={CC0_URL}>CC0 1.0 Universal</External>, to the fullest extent of the
        copyright and related rights (including database rights) you hold in it. Anyone may then
        copy, modify, distribute and use it, including commercially, without asking permission or
        giving credit. The CC0 legal code sets out the full terms.
      </p>
      <h3>Fallback licence</h3>
      <p>
        If any part of the dedication is invalid or ineffective under applicable law, then, as
        section 3 of CC0 provides, you grant every person a worldwide, royalty-free,
        non-transferable, non-sublicensable, non-exclusive, irrevocable and unconditional licence to
        exercise your rights in the trace for any purpose, for the longest period the law allows. To
        the extent the law allows, you also waive, or agree not to assert, any moral rights you have
        in it.
      </p>
      <h3>Irrevocable, with no recall</h3>
      <p>
        You cannot withdraw a CC0 dedication. You can unpublish a trace, which returns it to draft
        and removes it from public view, or delete it, which removes it from our storage. Either
        way, we invalidate our cached exports that contain it.{" "}
        <strong>
          Copies that anyone has already viewed, downloaded, exported, cached, archived or included
          in a dataset cannot be recalled, remain available under CC0, and are outside our control.
        </strong>
      </p>
      <h3>What CC0 does not cover</h3>
      <ul>
        <li>
          Rights you do not hold. Your dedication cannot cover third-party material, which is why
          you must not publish material you are not free to share.
        </li>
        <li>Trademark and patent rights, which CC0 expressly does not waive.</li>
        <li>Other people’s rights of privacy or publicity.</li>
        <li>
          Your username, profile, reputation and votes. These are shown on the Service but are not
          part of the trace data that CC0 covers.
        </li>
      </ul>
      <h3>Collections</h3>
      <p>
        While a collection is public, its title, description, README, tags and item notes are public
        content. By making a collection public, or by adding or editing that text while it is
        public, you dedicate the text to the public domain under CC0, on the same terms as traces.
        Exports of collections include a CC0 dataset card. The text of a private collection is
        covered only by the licence in <See id="your-content" /> and is visible only to its owner,
        its contributors and Admins.
      </p>

      <Section id="draft-review" />
      <ul>
        <li>
          Uploads start as private drafts, unless you publish at upload time. Before you publish,
          review the whole draft, including tool calls and their output, and use{" "}
          <em>Redact selection</em> to remove anything the automated tools missed.
        </li>
        <li>
          Redaction happens on your computer before upload. The server does not scan uploads again;
          the only content it removes is what you redact with <em>Redact selection</em>, which it
          also remembers, encrypted, to remove from later uploads of the same session.
        </li>
        <li>
          Automated redaction is imperfect. It can miss secrets in unusual formats, split across
          lines or encoded; it can miss names and other personal data; it does not treat proprietary
          code or business logic as secret; and context can still reveal who you are. Redaction also
          changes content, so a trace is not an exact record of the original session. See the{" "}
          <Link href="/disclaimer">Disclaimer</Link> and{" "}
          <Link href="/docs/redaction">how redaction works</Link>.
        </li>
        <li>
          <strong>
            You alone are responsible for reviewing and deciding what you publish. We are not
            responsible for secrets, personal data or confidential information that redaction did
            not remove.
          </strong>
        </li>
        <li>
          If you find a secret in one of your traces, revoke or rotate it immediately and treat it
          as compromised. Use the <em>Report</em> button on the trace: a leak reported by its owner
          hides the trace immediately. Unpublishing or deleting the trace does not recall copies
          that others already have.
        </li>
      </ul>

      <Section id="acceptable-use" />
      <p>You must not use the Service, or try to use it, for any of the following.</p>
      <h3>Content</h3>
      <ul>
        <li>Content that is illegal, or that promotes or facilitates illegal activity.</li>
        <li>
          Malware, ransomware or other code designed to cause harm, or content that disguises
          harmful commands so that others will run them.
        </li>
        <li>
          Sexual content involving minors. We will report it to the authorities as the law requires.
        </li>
        <li>Sexually explicit or gratuitously violent material.</li>
        <li>Harassment, threats, hate speech, or incitement to violence.</li>
        <li>
          Doxxing: content that identifies, locates or exposes a person without their consent.
        </li>
        <li>Other people’s personal data.</li>
        <li>Secrets or credentials, whether yours or anyone else’s.</li>
        <li>
          Content that infringes copyright, trademarks, trade secrets or other intellectual property
          rights, or that discloses confidential information, including employer or client code you
          are not allowed to share.
        </li>
        <li>
          Spam, advertising, or traces that are fabricated or materially altered and presented as
          genuine sessions.
        </li>
      </ul>
      <h3>Community</h3>
      <ul>
        <li>
          Manipulating votes, likes, reputation or rankings, for example with sock-puppet or
          multiple accounts, vote rings, bots, or by buying, selling or trading votes.
        </li>
        <li>Filing false, abusive or bad-faith reports.</li>
        <li>
          Impersonating any person or organisation, or misrepresenting your affiliation with them.
        </li>
        <li>Creating or using another account to get around a ban or suspension.</li>
      </ul>
      <h3>Technical</h3>
      <ul>
        <li>
          Scraping or crawling in a way that harms or places an unreasonable load on the Service.
          Use the API and export features instead.
        </li>
        <li>
          Circumventing or probing rate limits, usage limits, authentication, access controls,
          client version checks or other security measures, or accessing accounts, drafts or private
          collections that are not yours.
        </li>
        <li>
          Reverse-engineering, decompiling or otherwise trying to extract non-public parts of the
          server, such as its configuration, credentials or data. This does not restrict anything
          the MIT License permits you to do with the published source code.
        </li>
        <li>
          Disrupting the Service, for example with denial-of-service attacks or files crafted to
          exploit or overload its processing (such as compression bombs).
        </li>
        <li>
          Automated abuse, including creating accounts automatically or uploading or publishing at a
          volume you cannot actually review.
        </li>
        <li>Breaking any applicable law, including export control and sanctions laws.</li>
        <li>Helping or encouraging anyone else to do any of the above.</li>
      </ul>
      <p>
        <See id="traces-code" /> sets out further rules for Traces Code and the inference gateway.
      </p>
      <p>
        If you believe you have found a security vulnerability, stop, do not access or keep other
        users’ data, and report it privately through{" "}
        <External href={SECURITY_REPORT_URL}>GitHub’s private vulnerability reporting</External> for
        the traces.host repository, never in a public issue (see <See id="contact" />
        ).
      </p>

      <Section id="using-traces" />
      <ul>
        <li>
          Traces are user-generated. We do not check them. They may be inaccurate, incomplete,
          outdated, insecure or malicious, and despite our rules some may contain secrets or
          personal data.
        </li>
        <li>
          <strong>Do not run commands or code from a trace without reviewing it first</strong>,
          especially on production systems or anywhere with access to credentials.
        </li>
        <li>
          Traces may contain text designed to manipulate AI systems (prompt injection). Treat them
          as untrusted input when you give them to an AI agent or use them for training.
        </li>
        <li>
          Under CC0, the person who published a trace gives no warranties about it, and neither do
          we.
        </li>
        <li>
          Some third-party rights may remain: code under other licences quoted in a trace,
          trademarks, patents, and the privacy rights of people mentioned in it. A publisher may
          also not have had the rights they claimed. You are responsible for respecting any rights
          that apply to your use.
        </li>
        <li>
          CC0 does not override privacy law. If a trace contains personal data, data protection law
          may apply to how you handle it.
        </li>
        <li>
          If you find a leaked secret or personal data, report the trace. Do not use, exploit or
          republish it. Using leaked credentials may be a crime.
        </li>
        <li>Search results and rankings are not endorsements.</li>
      </ul>

      <Section id="community" />
      <h3>Votes and reputation</h3>
      <ul>
        <li>
          You can vote on a published trace if your account is not banned, your GitHub account is at
          least 30 days old, your traces.host account is at least 72 hours old, and the trace is not
          yours. These requirements may change.
        </li>
        <li>The weight of your vote grows with your reputation.</li>
        <li>
          You earn reputation from votes on your published traces. It can go down, for example if a
          trace of yours is removed as spam. Reporting a leak in your own trace is never treated as
          spam, though a removed trace no longer earns reputation from its votes. Reputation is
          recalculated regularly.
        </li>
        <li>Individual votes and likes are not shown publicly.</li>
      </ul>
      <h3>Ranking and hiding</h3>
      <p>
        Traces are ranked automatically using weighted votes and other signals. Traces that receive
        consistently low quality ratings may be hidden from default listings.
      </p>
      <h3>Collections, contributors and likes</h3>
      <p>
        You can create public or private collections of published traces and invite contributors,
        who can add traces and notes once they accept the invitation. Each person is responsible for
        what they add. The contributor list of a public collection is shown publicly; people who
        have not accepted an invitation are not on it. Signed-in users can like collections. Adding
        a trace to a collection does not change its licence.
      </p>
      <h3>Our discretion</h3>
      <p>
        We design these features and may change them at any time without notice, including
        eligibility rules, vote weights, formulas, thresholds, tiers and rankings. We may void
        votes, adjust or reset reputation, hide collections and remove collection items. Votes,
        likes, reputation and tiers have no monetary value, are not your property, cannot be
        transferred or sold, and are not an endorsement by us.
      </p>

      <Section id="moderation" />
      <h3>Reporting</h3>
      <p>
        Anyone can report a published trace with the <em>Report</em> button, with or without an
        account, choosing a reason such as a personal information leak, a secret leak, low quality,
        spam or malicious content. A leak report from the trace’s owner, or from an established
        signed-in user, quarantines the trace immediately while we review it; other reports,
        including every report filed without signing in, go to a review queue. Do not put more
        personal data or secrets in a report than you need to.
      </p>
      <h3>What we may do</h3>
      <p>
        We are not obliged to monitor the Service, but Admins can see all Content, including drafts
        and private collections, for moderation, abuse prevention, security and support. At our
        discretion, at any time and with or without notice, we may:
      </p>
      <ul>
        <li>quarantine (hide pending review), remove or restore traces;</li>
        <li>hide or unhide collections and remove collection items;</li>
        <li>void votes and adjust reputation;</li>
        <li>limit or block access to the inference gateway, and revoke credit;</li>
        <li>limit features, revoke credentials, and suspend or ban accounts; and</li>
        <li>take any other action we consider appropriate to enforce these Terms or the law.</li>
      </ul>
      <p>Admin actions are recorded in an audit log.</p>
      <h3>Effect of quarantine and removal</h3>
      <ul>
        <li>
          A quarantined trace is visible only to you and Admins, and cannot be published while it is
          quarantined.
        </li>
        <li>
          A trace removed by an Admin is hidden from everyone, including you, and the session cannot
          be uploaded again. We keep its content for 90 days after removal, so that we can handle
          appeals and disputes, and then delete it automatically. A record of the removal (its date,
          reason and statistics, but not its content) remains until you delete your account. You can
          delete the content sooner from the trace’s page. If the trace earned credit, the credit is
          taken back as described in <See id="traces-code" />.
        </li>
        <li>
          We may place a removed trace on legal hold, for example during a copyright dispute or
          where the law requires us to preserve it. While it is on hold we keep its content, and you
          cannot delete it or delete your account in Settings → Account; we delete it once the hold
          is lifted and the 90 days have passed.
        </li>
      </ul>
      <h3>If you disagree</h3>
      <p>
        If you think we made a mistake, contact us using the route in <See id="contact" />. We will
        review your request in good faith, but our decision is final, subject to any rights you have
        under applicable law.
      </p>
      <h3>Legal requests</h3>
      <p>
        We may preserve or disclose Content and account information when we believe the law requires
        it, or to protect the rights, property or safety of users, the public or us, as described in
        the <Link href="/privacy">Privacy notice</Link>.
      </p>

      <Section id="copyright" />
      <p>
        We respect intellectual property rights and expect users to do the same. If you believe
        Content on the Service infringes a copyright you own or are authorised to act for, follow
        the procedure below. If a trace leaks your personal data or a secret, use the{" "}
        <em>Report</em> button instead, which is faster.
      </p>
      {DMCA_AGENT ? (
        <>
          <h3>Designated agent</h3>
          <p>
            Our agent designated to receive notices of claimed infringement under
            17&nbsp;U.S.C.&nbsp;§&nbsp;512(c) is:
          </p>
          <address className="not-italic">
            {DMCA_AGENT.name}
            <br />
            {DMCA_AGENT.address}
            <br />
            <a href={`mailto:${DMCA_AGENT.email}`}>{DMCA_AGENT.email}</a>
            {DMCA_AGENT.phone ? (
              <>
                <br />
                {DMCA_AGENT.phone}
              </>
            ) : null}
            <br />
            US Copyright Office designation {DMCA_AGENT.registrationNumber}
          </address>
          <p>You may send a notice to the agent instead of using the route below.</p>
        </>
      ) : null}
      <h3>How to send a notice</h3>
      <p>
        <External href={LEGAL_CONTACT_URL}>Open a GitHub issue</External> titled “Copyright notice”
        and include nothing else: no link to the trace, no name and no details, because issues are
        public. We will reply to arrange a private channel, and you then send us the full notice.
      </p>
      <h3>What a notice must contain</h3>
      <ol>
        <li>Your physical or electronic signature.</li>
        <li>
          Identification of the copyrighted work you say is infringed, or, for several works, a
          representative list.
        </li>
        <li>
          Identification of the material you say is infringing, with the URL of each trace or
          collection and enough detail for us to find the material within it.
        </li>
        <li>Your name, postal address, telephone number and email address.</li>
        <li>
          A statement that you believe in good faith that the use is not authorised by the copyright
          owner, its agent or the law.
        </li>
        <li>
          A statement that the information in the notice is accurate and, under penalty of perjury,
          that you are the copyright owner or authorised to act on the owner’s behalf.
        </li>
      </ol>
      <p>
        We may ignore incomplete notices or ask you to complete them. If you knowingly misrepresent
        that material is infringing, you may be liable for damages, including under
        17&nbsp;U.S.C.&nbsp;§&nbsp;512(f).
      </p>
      <h3>What happens next</h3>
      <p>
        We may remove or disable access to the material and tell the person who uploaded it. We may
        give them a copy of your notice with your personal contact details removed.
      </p>
      <h3>Counter-notice</h3>
      <p>
        If your Content was removed and you believe that was a mistake or misidentification, send a
        counter-notice by the same route, titling the issue “Counter-notice”. It must contain:
      </p>
      <ol>
        <li>Your physical or electronic signature.</li>
        <li>
          Identification of the material that was removed and the URL where it appeared before
          removal.
        </li>
        <li>
          A statement, under penalty of perjury, that you believe in good faith that the material
          was removed as a result of a mistake or misidentification.
        </li>
        <li>Your name, postal address and telephone number.</li>
        <li>
          A statement that you consent to the jurisdiction of the federal district court for the
          judicial district where your address is located (or, if your address is outside the United
          States, the state and federal courts located in Oklahoma), and that you will accept
          service of process from the person who sent the original notice or their agent.
        </li>
      </ol>
      <p>
        We may send your counter-notice, including your contact details, to the person who sent the
        original notice. If they do not tell us within 10 business days that they have started court
        proceedings about the material, we may restore it at our discretion.
      </p>
      <h3>Repeat infringers</h3>
      <p>
        We will terminate the accounts of users who repeatedly infringe copyright, in appropriate
        circumstances. We may also act on a single serious infringement.
      </p>
      <h3>Other intellectual property complaints</h3>
      <p>
        For complaints about trademarks, trade secrets or confidential information, use the same
        route with an issue titled “IP complaint”, and give us equivalent information when we follow
        up.
      </p>

      <Section id="privacy" />
      <p>
        The <Link href="/privacy">Privacy notice</Link> explains what personal data we process and
        why, including what we keep and for how long (
        <Link href="/privacy#retention">retention</Link>), the rights you have and how to use them (
        <Link href="/privacy#your-rights">your rights</Link>), the cookies we use (
        <Link href="/privacy#cookies">cookies</Link>), and how to reach us about privacy (
        <Link href="/privacy#contact">privacy contact</Link>). By using the Service, you acknowledge
        that you have read it.
      </p>

      <Section id="third-party-services" />
      <p>
        The Service depends on third-party services. Each is governed by its own terms and privacy
        policy, which we do not control:
      </p>
      <ul>
        <li>
          <External href="https://docs.github.com/en/site-policy/github-terms/github-terms-of-service">
            GitHub
          </External>
          : sign-in identity, public account information, and the issue tracker we use for contact.
        </li>
        <li>
          <External href="https://clerk.com/legal/terms">Clerk</External>: authentication, sessions
          and API keys.
        </li>
        <li>
          <External href="https://railway.com/legal/terms">Railway</External>: hosting, database and
          file storage, in the United States.
        </li>
        <li>
          <External href="https://huggingface.co/terms-of-service">Hugging Face</External>: optional
          redaction model downloads from the CLI.
        </li>
        <li>
          <External href="https://docs.npmjs.com/policies/terms">npm</External>: distribution of the
          CLI.
        </li>
        <li>
          Model providers: generating responses to Traces Code requests, under their own terms (see{" "}
          <See id="traces-code" />
          ).
        </li>
        <li>
          Your coding-agent providers, whose terms govern your use of their tools and may limit what
          you can share.
        </li>
      </ul>
      <p>
        We are not responsible for third-party services, and their outages may affect the Service.
        Links to third-party sites are not endorsements.
      </p>

      <Section id="api" />
      <ul>
        <li>
          You may use the API with an API key, in line with the{" "}
          <Link href="/docs/api">API documentation</Link> and these Terms.
        </li>
        <li>
          We apply rate limits, per account, per IP address or both, to actions such as uploads,
          votes, reports, exports, creating collections, likes and CLI sign-ins, together with size
          and count limits. For example, uploads are currently limited to 50 MiB compressed and 200
          MiB uncompressed. Limits may change at any time. Do not try to evade them.
        </li>
        <li>
          The server may reject outdated versions of the CLI or its redactor. If it does, update the
          CLI. Do not misrepresent your client’s version to get around this.
        </li>
        <li>
          We may change, version or retire API endpoints. We try to keep <code>/api/v1</code> stable
          but do not guarantee it.
        </li>
        <li>
          The inference gateway and the endpoints Traces Code uses to obtain gateway tokens are not
          part of the public API. <See id="traces-code" /> governs their use.
        </li>
        <li>
          If you build something on the API, it must comply with these Terms, must not suggest that
          we endorse it, and you are responsible for it and its users.
        </li>
      </ul>

      <Section id="service-changes" />
      <ul>
        <li>
          We may change, add or remove features, change limits, and suspend or discontinue all or
          part of the Service, including free inference and credit, temporarily or permanently, at
          any time and with or without notice. If we decide to shut the Service down permanently, we
          intend to post a notice on the site in advance where practical.
        </li>
        <li>
          The Service is free and comes with no service level agreement. It may be unavailable for
          maintenance or because of outages.
        </li>
        <li>
          <strong>
            We do not guarantee backups. Content may be lost or corrupted. Keep your own copies of
            anything you care about.
          </strong>{" "}
          The CLI does not delete your original session files, but your coding agent may clean them
          up on its own schedule.
        </li>
        <li>
          To the extent the law allows, we are not liable to you for any change, suspension or
          discontinuation of the Service.
        </li>
      </ul>

      <Section id="termination" />
      <ul>
        <li>
          You may stop using the Service at any time, and delete your account as described in{" "}
          <See id="account-deletion" />.
        </li>
        <li>
          We may suspend, restrict or terminate your access (including access to the inference
          gateway), ban your account, revoke your credentials or credit, or remove your Content, at
          any time and with or without notice, if we reasonably believe you have broken these Terms,
          if this is needed to protect the Service, its users, third parties or us, if the law
          requires it, or if we discontinue the Service. To the extent the law allows, we may also
          do so for any other reason.
        </li>
        <li>
          If you are banned, you cannot create, upload, publish, vote or use the inference gateway.
          Your profile and collections are hidden, and your traces are removed from search, listings
          and exports. You must not create another account. You can still delete your account in
          Settings → Account. If you do, we keep your GitHub account id and the reason for the ban,
          so that signing up again with the same GitHub account creates a banned account.
        </li>
        <li>
          Termination does not affect copies of published traces that others already have, which
          remain under CC0.
        </li>
        <li>
          These provisions survive the end of this agreement: <See id="definitions" />, the licences
          and promises in <See id="your-content" /> (for as long as we hold Your Content),{" "}
          <See id="publishing-cc0" />, <See id="using-traces" />, <See id="copyright" /> (for
          notices already sent), and sections {sectionNumber("warranties")} to{" "}
          {sectionNumber("general")}, together with any other provision that by its nature should
          survive.
        </li>
      </ul>

      <Section id="account-deletion" />
      <p>
        You can delete your account in <Link href="/settings/account">Settings → Account</Link>.{" "}
        <strong>
          Deletion takes effect immediately and is permanent. There is no grace period and it cannot
          be undone.
        </strong>{" "}
        While one of your traces is on legal hold (see <See id="moderation" />
        ), Settings → Account cannot delete your account; contact us instead.
      </p>
      <p>Deleting your account deletes:</p>
      <ul>
        <li>your profile;</li>
        <li>all your traces, whatever their status, and their files;</li>
        <li>the votes you cast (affected traces are re-scored);</li>
        <li>your exports, and exports of your collections;</li>
        <li>
          the collections you own, with their items, contributors and likes, and your memberships
          and likes in other collections;
        </li>
        <li>your upload records, CLI and Traces Code login requests and reputation history;</li>
        <li>
          your Traces Code usage records, limits, credit, debt and credit history (unused credit is
          lost); and
        </li>
        <li>
          finally, your Clerk sign-in account, which ends your sessions and API keys, including the
          one Traces Code uses.
        </li>
      </ul>
      <p>
        Exports created by others that contain your traces are invalidated. If your Clerk sign-in
        account is deleted another way, the same deletion happens on traces.host, including traces
        on legal hold.
      </p>
      <p>Some records remain after deletion, with the link to your account removed:</p>
      <ul>
        <li>reports you filed, and reports about your traces;</li>
        <li>audit log entries about actions involving you;</li>
        <li>traces you added to other people’s collections, without your attribution; and</li>
        <li>other users’ reputation records that refer to your activity.</li>
      </ul>
      <p>
        If your account was banned, we also keep your GitHub account id and the ban reason (see{" "}
        <See id="termination" />
        ).
      </p>
      <p>
        Deleted data may also persist in our hosting provider’s backups until they rotate. Copies
        that others downloaded or exported before deletion remain under CC0. See{" "}
        <Link href="/privacy#retention">retention</Link> in the Privacy notice.
      </p>
      <p>
        You can also delete or unpublish individual traces at any time. Deleting a trace removes it
        and all its revisions permanently and reverses the reputation it earned. Unpublishing
        returns it to draft; its votes are kept but stop counting. If the trace earned credit,
        unpublishing or deleting it takes back part of that credit, as described in{" "}
        <See id="traces-code" />.
      </p>

      <Section id="warranties" />
      <p>
        <strong>
          The Service, the CLI, Traces Code, the inference gateway, model output, credit, the
          redaction tools and all Content, including traces in the library, are provided “as is” and
          “as available”, with all faults and without warranties of any kind, whether express,
          implied or statutory.
        </strong>
      </p>
      <p>
        <strong>
          To the maximum extent permitted by law, we disclaim all warranties, including implied
          warranties of merchantability, fitness for a particular purpose, title, non-infringement,
          quiet enjoyment and accuracy, and any warranties arising from course of dealing or usage
          of trade.
        </strong>
      </p>
      <p>In particular, we do not warrant that:</p>
      <ul>
        <li>redaction will remove all secrets, personal data or confidential information;</li>
        <li>the Service will be uninterrupted, timely, secure or error-free;</li>
        <li>Content will be accurate, safe, lawful or free of malicious code;</li>
        <li>your data will not be lost or corrupted;</li>
        <li>defects will be corrected;</li>
        <li>
          model output, or code Traces Code writes, will be accurate, secure, working, free of
          third-party rights or fit for your purpose;
        </li>
        <li>free inference, any model, any amount of usage or credit will remain available; or</li>
        <li>the CLI will keep working with your coding agents as their file formats change.</li>
      </ul>
      <p>
        You use the Service, the CLI and Traces Code at your own risk, and you are responsible for
        any damage to your systems or loss of data that results. No advice or information you get
        from us or through the Service creates a warranty. Some jurisdictions do not allow implied
        warranties to be excluded; there, the exclusions apply to the fullest extent permitted, and
        any implied warranty lasts only for the shortest period the law allows. See also the{" "}
        <Link href="/disclaimer">Disclaimer</Link>.
      </p>

      <Section id="liability" />
      <p>
        <strong>
          To the maximum extent permitted by law, neither we nor anyone acting on our behalf
          (including Admins) will be liable for any indirect, incidental, special, consequential,
          exemplary or punitive damages, or for any loss of profits, revenue, data, goodwill or
          business, or the cost of substitute services,
        </strong>{" "}
        arising out of or relating to these Terms or the Service, including damages resulting from:
      </p>
      <ul>
        <li>
          secrets, personal data or confidential information in Content that you or others upload or
          publish, including anything redaction missed;
        </li>
        <li>your use of traces from the library, including running code or commands from them;</li>
        <li>
          code Traces Code writes, commands it runs or other actions it takes on your systems, and
          model output;
        </li>
        <li>the processing of your content by model providers;</li>
        <li>the conduct or Content of other users or third parties;</li>
        <li>unauthorised access to your account, credentials or data;</li>
        <li>
          any suspension, discontinuation or loss of data, or any change to, limit on or end of free
          inference or credit; or
        </li>
        <li>third-party services.</li>
      </ul>
      <p>
        <strong>
          To the maximum extent permitted by law, our total liability for all claims arising out of
          or relating to these Terms or the Service is fifty US dollars (US$50).
        </strong>
      </p>
      <p>
        These limits apply whatever the legal theory (contract, tort including negligence, strict
        liability, statute or otherwise), even if we were told the damage was possible, and even if
        a remedy fails of its essential purpose. The Service is free, and we could not provide it
        without these limits.
      </p>
      <p>
        Nothing in these Terms excludes or limits liability that cannot be excluded or limited under
        applicable law, such as liability for fraud or fraudulent misrepresentation, for death or
        personal injury caused by negligence, or for gross negligence or wilful misconduct where the
        law forbids excluding it, or your statutory rights as a consumer. Where the law does not
        allow liability to be limited to US$50, our liability is limited to the smallest amount the
        law permits. Some jurisdictions do not allow some of these exclusions or limits, so some of
        them may not apply to you.
      </p>

      <Section id="indemnity" />
      <p>
        To the extent the law allows, you will defend, indemnify and hold harmless us and anyone
        acting on our behalf from all claims, demands, losses, liabilities, damages, costs and
        expenses (including reasonable legal fees) arising out of or relating to:
      </p>
      <ul>
        <li>
          Your Content, including any secret, personal data or third-party material in it, and
          content you send to model providers through Traces Code;
        </li>
        <li>your use of the Service, the CLI or Traces Code;</li>
        <li>your breach of these Terms or of the promises you make in them;</li>
        <li>
          your violation of any law or of anyone else’s rights, including your employer’s or
          client’s; or
        </li>
        <li>anyone’s use of your account or credentials.</li>
      </ul>
      <p>
        We will tell you about any such claim, although a delay in doing so relieves you of your
        obligations only to the extent it prejudices you. We may take control of the defence, and
        you will cooperate with us. You will not settle a claim in a way that imposes an obligation
        on us without our consent. If you are a consumer and the law of your country restricts
        indemnities like this one, this section applies only as far as that law allows.
      </p>

      <Section id="governing-law" />
      <ul>
        <li>
          These Terms, and any dispute arising out of or relating to them or the Service, are
          governed by the laws of the State of Oklahoma, United States, and applicable US federal
          law, without regard to conflict-of-laws rules.
        </li>
        <li>
          The state and federal courts located in Oklahoma have exclusive jurisdiction over any such
          dispute. You and we consent to personal jurisdiction and venue in those courts and waive
          any objection that they are an inconvenient forum.
        </li>
        <li>
          If you are a consumer, nothing in these Terms takes away the protection of mandatory
          consumer law in the country where you live, including any right you have under that law to
          bring proceedings in your local courts or to rely on your local law.
        </li>
        <li>
          Before starting proceedings, please contact us using the route in <See id="contact" /> so
          that we can try to resolve the issue informally.
        </li>
      </ul>

      <Section id="export-control" />
      <p>The Service is operated from the United States. By using it, you confirm that:</p>
      <ul>
        <li>
          you are not located in, ordinarily resident in, or organised under the laws of a country
          or region subject to comprehensive US sanctions;
        </li>
        <li>
          you are not on, or owned or controlled by anyone on, a US government restricted-party
          list, such as the Treasury Department’s Specially Designated Nationals list or the
          Commerce Department’s Entity List;
        </li>
        <li>
          you will not use the Service or the CLI in breach of US export control or sanctions laws,
          or those that apply to you where you are; and
        </li>
        <li>
          you will not upload export-controlled technical data, since published traces are public.
        </li>
      </ul>

      <Section id="changes" />
      <ul>
        <li>
          We may change these Terms. We will post the updated version on this page and update the
          “Last updated” date.
        </li>
        <li>
          For material changes, we will give notice on the site, for example with a banner or when
          you sign in or publish, before the changes take effect where practical. You will need to
          accept the updated Terms before you publish again.
        </li>
        <li>
          Changes take effect when posted unless the notice says otherwise. If you continue to use
          the Service after that, or accept the updated Terms when we ask, you agree to them. If you
          do not agree, stop using the Service and delete your account.
        </li>
        <li>Changes do not apply to disputes that arose before they took effect.</li>
        <li>We do not collect email addresses, so please check this page from time to time.</li>
      </ul>

      <Section id="general" />
      <ul>
        <li>
          <strong>Entire agreement.</strong> These Terms and the{" "}
          <Link href="/disclaimer">Disclaimer</Link>, together with the confirmations you give in
          the Service (such as the CC0 confirmation when you publish), are the entire agreement
          between you and us about the Service, and replace any earlier agreement on that subject.
          The MIT License and the other applicable open-source licences separately govern the source
          code, and CC0 governs published Content. If these Terms conflict with the Disclaimer,
          these Terms prevail. The <Link href="/privacy">Privacy notice</Link> describes how we
          handle personal data; it informs you but is not part of this contract.
        </li>
        <li>
          <strong>Severability.</strong> If a court finds any provision unenforceable, it will be
          enforced to the maximum extent possible or, if that is not possible, removed, and the rest
          of these Terms will remain in effect.
        </li>
        <li>
          <strong>No waiver.</strong> If we do not enforce a provision, that is not a waiver of our
          right to enforce it later.
        </li>
        <li>
          <strong>Assignment.</strong> You may not assign or transfer your rights or obligations
          under these Terms without our prior written consent. We may assign or transfer them, in
          whole or in part, including to any person or company that takes over operating the
          Service. If the operator of the Service changes, we will post a notice on the site.
        </li>
        <li>
          <strong>Force majeure.</strong> We are not liable for any delay or failure caused by
          events beyond our reasonable control, such as natural disasters, failures of the internet,
          hosting or other third-party services, attacks, government action, epidemics, or the
          illness or incapacity of the operator.
        </li>
        <li>
          <strong>No third-party beneficiaries.</strong> Nobody else has rights under these Terms,
          except that everyone benefits from the CC0 dedication and fallback licence in{" "}
          <See id="publishing-cc0" />, and people acting on our behalf may rely on{" "}
          <See id="liability" /> and <See id="indemnity" />.
        </li>
        <li>
          <strong>Relationship.</strong> These Terms do not create a partnership, employment, agency
          or joint venture between you and us.
        </li>
        <li>
          <strong>Headings.</strong> Headings, the key points summary and the table of contents are
          for convenience only and do not affect how these Terms are interpreted.
        </li>
        <li>
          <strong>Language.</strong> These Terms are written in English. If we provide a
          translation, the English version prevails.
        </li>
        <li>
          <strong>Notices.</strong> We may give you notice through the Service, for example on the
          site, in Settings, in the CLI, or in reply to a GitHub issue you opened. You give us
          notice using the routes in <See id="contact" />. Electronic communications satisfy any
          requirement for notices to be in writing.
        </li>
      </ul>

      <Section id="contact" />
      <p>Which route to use depends on what you need:</p>
      <ul>
        <li>
          <strong>A security vulnerability</strong>: report it privately through{" "}
          <External href={SECURITY_REPORT_URL}>GitHub’s private vulnerability reporting</External>{" "}
          (“Report a vulnerability” on the repository’s Security tab; it needs a free GitHub
          account). Only we can see these reports. Never report a vulnerability in a public issue.
          The repository’s{" "}
          <External href={`${REPO_URL}/blob/main/SECURITY.md`}>SECURITY.md</External> explains what
          to include.
        </li>
        <li>
          <strong>Leaked personal data or a secret in a trace</strong>: use the <em>Report</em>{" "}
          button on that trace. It works without an account, and you may leave an email address so
          that we can reach you about it.
        </li>
        <li>
          <strong>Everything else</strong>: the{" "}
          <External href={LEGAL_CONTACT_URL}>traces.host issue tracker on GitHub</External>.{" "}
          <strong>Issues are public.</strong> For anything private, such as a privacy request, a
          copyright notice or counter-notice, or a request about your own personal data, open an
          issue that states only the type of request (for example “Privacy request” or “Copyright
          notice”) and contains no personal or sensitive details. We will follow up so that you can
          continue privately.
          {LEGAL_EMAIL ? (
            <>
              {" "}
              You can also email <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.
            </>
          ) : null}
        </li>
      </ul>
      <p>
        For privacy matters, see also <Link href="/privacy#contact">how to contact us</Link> in the
        Privacy notice.
      </p>
      <p>Many requests can be handled without contacting us:</p>
      <ul>
        <li>
          use the <em>Report</em> button on a trace, with or without an account, to report a leak of
          personal data or a secret, which hides the trace immediately when the report comes from
          its owner;
        </li>
        <li>unpublish or delete your own traces from their pages;</li>
        <li>
          revoke API keys in <Link href="/settings/tokens">Settings → Tokens</Link>; and
        </li>
        <li>
          delete your account in <Link href="/settings/account">Settings → Account</Link>.
        </li>
      </ul>
      <p>These Terms were last updated on {LEGAL_LAST_UPDATED}.</p>
    </LegalPage>
  );
}
