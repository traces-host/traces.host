import { type AcceptTermsRequest, Me, ROUTES } from "@traces-host/api-contract";
import type { ApiClient } from "../api/client.js";
import { ApiRequestError, errorReason, TracesError } from "../api/errors.js";

/** Website pages for the legal documents publishing requires (the API and the site share an origin). */
export interface TermsLinks {
  terms: string;
  disclaimer: string;
  privacy: string;
  /** Account settings, where the Terms can be accepted in the browser. */
  account: string;
}

export function termsLinks(origin: string): TermsLinks {
  return {
    terms: `${origin}/terms`,
    disclaimer: `${origin}/disclaimer`,
    privacy: `${origin}/privacy`,
    account: `${origin}/settings/account`,
  };
}

/** The note shown before asking to accept the Terms (CLI prompt and TUI). */
export function termsNoticeLines(links: TermsLinks): string[] {
  return [
    "Publishing requires accepting the traces.host Terms of Service and Disclaimer",
    "and having read the Privacy notice:",
    "",
    `  Terms of Service  ${links.terms}`,
    `  Disclaimer        ${links.disclaimer}`,
    `  Privacy notice    ${links.privacy}`,
  ];
}

/**
 * Whether the user must accept the current Terms before publishing. `termsAccepted` is absent on
 * servers that predate versioned Terms; they don't enforce it, so nothing is needed.
 */
export function needsTermsAcceptance(me: Me): boolean {
  return me.termsAccepted === false;
}

/** POST /me/terms for `version` (the `termsVersion` from a fresh GET /me). */
export async function acceptTerms(
  client: ApiClient,
  version: string | undefined,
  links: TermsLinks = termsLinks(client.origin),
): Promise<Me> {
  if (!version) {
    throw new TracesError(
      `The server did not say which Terms version to accept. Accept the Terms at ${links.account} and try again.`,
    );
  }
  const body: AcceptTermsRequest = { version };
  try {
    return await client.post(ROUTES.acceptTerms, body, { schema: Me });
  } catch (e) {
    if (
      e instanceof ApiRequestError &&
      e.status === 409 &&
      errorReason(e.details) === "terms_outdated"
    ) {
      throw new TracesError(
        `The Terms changed while you were accepting them; nothing was published. ` +
          `Review the current version at ${links.terms} and run the command again.`,
      );
    }
    throw e;
  }
}
