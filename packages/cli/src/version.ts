import { REDACTOR_VERSION } from "@traces-host/redact";

/** Keep in sync with package.json (checked by test/version.test.ts). */
export const CLI_VERSION = "0.2.2";

/** "redact@0.1.0" -> "0.1.0" */
export function bareVersion(tagged: string): string {
  const at = tagged.lastIndexOf("@");
  return at >= 0 ? tagged.slice(at + 1) : tagged;
}

/** Value of the `x-traces-client` header: `cli/<version> redact/<version>`. */
export function clientHeaderValue(): string {
  return `cli/${CLI_VERSION} redact/${bareVersion(REDACTOR_VERSION)}`;
}

export const NPM_PACKAGE = "@traces-host/cli";
