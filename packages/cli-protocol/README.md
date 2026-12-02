# @traces-host/cli-protocol

The protocol `traces rpc` serves: JSON-RPC 2.0 over stdio, one JSON object per line, between the user's installed
traces CLI and another program (Traces Code uses it for `/traces upload` and `/traces publish`). Types and constants
only; see `src/index.ts` for every method, notification and error.

The CLI does the work with its own login, `redact.toml`, NER models and upload history. Trace content never crosses
the pipe, only counts, risk flags, masked previews and links.

A typical upload:

1. `initialize` with `PROTOCOL_VERSION` (a mismatch fails with `ProtocolError`).
2. `auth.status`; `auth.login` if needed (it sends `auth.prompt` with the link and code to show).
3. `redaction.status`; `redaction.download` only after the user agreed to download the models.
4. `prepare`: the redaction report, `blocked`, and `previous` (the last upload of the session).
5. `consent.status`; `consent.acceptDisclaimer` and `consent.acceptTerms` only after the user accepted them.
6. `upload` (`$/progress` notifications), then `release` and `shutdown`.

The CLI refuses `upload` until the disclaimer was accepted and never downloads models on its own.
