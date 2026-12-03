import { bareVersion, type ClientIdentity, clientHeaderValue } from "@traces-host/sdk";

/** Keep in sync with package.json (checked by test/version.test.ts). */
export const CLI_VERSION = "0.4.0";

export const NPM_PACKAGE = "@traces-host/cli";

/** What this CLI reports to traces.host (`x-traces-client`) and names in upgrade errors. */
export const CLI_CLIENT: ClientIdentity = { version: CLI_VERSION, packageName: NPM_PACKAGE };

export { bareVersion };

/** Value of the `x-traces-client` header: `cli/<version> redact/<version>`. */
export function cliClientHeader(): string {
  return clientHeaderValue(CLI_CLIENT);
}
