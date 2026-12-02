# @traces-host/sdk

The `traces` CLI's functionality as a library, with no terminal I/O: sign-in (device flow, API keys, `TRACES_TOKEN`),
local session discovery, local redaction with the optional NER models, the upload disclaimer and Terms, uploads and
collections. The CLI (`packages/cli`) is built on it, and `traces rpc` exposes it to other programs such as Traces
Code (see `packages/cli-protocol`).

```ts
import { createTraces } from "@traces-host/sdk";

const traces = createTraces({ client: { version: "0.3.0", packageName: "@traces-host/cli" } });
const ref = await traces.resolveSession("3f9c2a1e");
const settings = await traces.redactionSettings();
const { context } = await traces.redactionContext(settings); // never downloads unless `download: true`
const prepared = await traces.prepare(ref, context);
if (!prepared.blocked) {
  // Ask the user first: these are never implied.
  await traces.acceptDisclaimer();
  const result = await traces.upload(prepared, { publish: false });
  console.log(result.url);
}
```

Rules every integration keeps:

- Nothing prompts or prints. Consent (the disclaimer, the Terms, publishing under CC0) is an explicit call made only
  after the user agreed; `upload` refuses until the disclaimer was accepted, and the server refuses publishing until
  the current Terms were.
- NER models are downloaded only when asked (`redactionContext(settings, { download: true })`).
- `client.version` is the traces CLI version the server version-gates; an integration reports the CLI version it ships.

The package is private to this workspace for now; the CLI bundles it.
