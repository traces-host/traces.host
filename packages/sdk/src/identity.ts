import { REDACTOR_VERSION } from "@traces-host/redact";

/**
 * Who is talking to traces.host. The server version-gates uploads on the `cli/<version>` part of
 * the `x-traces-client` header (and on the redactor version, which the SDK fills in itself), so
 * a client built on the SDK reports the traces CLI version it ships with.
 */
export interface ClientIdentity {
  /** The traces CLI version, as gated by the server (`minCliVersion`). */
  version: string;
  /** The npm package users upgrade when the server stops accepting `version`. */
  packageName: string;
}

/** "redact@0.1.0" -> "0.1.0" */
export function bareVersion(tagged: string): string {
  const at = tagged.lastIndexOf("@");
  return at >= 0 ? tagged.slice(at + 1) : tagged;
}

/** Value of the `x-traces-client` header: `cli/<version> redact/<version>`. */
export function clientHeaderValue(client: ClientIdentity): string {
  return `cli/${client.version} redact/${bareVersion(REDACTOR_VERSION)}`;
}
