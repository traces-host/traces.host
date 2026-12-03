/**
 * The `traces rpc` protocol: how another program (Traces Code, an editor) drives the user's
 * installed traces CLI. JSON-RPC 2.0, one JSON object per line: requests on the CLI's stdin,
 * responses and notifications on its stdout. stderr carries free-form diagnostics only.
 *
 * The CLI does all the work with its own login, redact.toml, NER models and upload history.
 * Trace content never crosses the pipe: only counts, flags, masked previews and links.
 *
 * Requests may be pipelined: anything sent after `initialize` waits for it to finish. Requests
 * run concurrently and answer in any order.
 *
 * Types and constants only (no runtime dependencies), so both sides can bundle it.
 */

/** Bumped on any incompatible change. `initialize` fails when the two sides differ. */
export const PROTOCOL_VERSION = 1;

/** The CLI subcommand that serves the protocol: `traces rpc [--api <url>]`. */
export const RPC_SUBCOMMAND = "rpc";

/**
 * The oldest CLI Traces Code accepts. `traces rpc` first shipped in 0.3.0; 0.4.0 is the first that
 * reports and enforces the name detector for publishing (`PrepareResult.nerRequiredForPublish`),
 * which Traces Code would otherwise read as "not required".
 */
export const MIN_CLI_VERSION = "0.4.0";

/** The longest line either side accepts, in bytes. */
export const MAX_LINE_BYTES = 1024 * 1024;

// ------------------------------------------------------------------ envelopes

export interface RpcRequest<P = unknown> {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: P;
}

export interface RpcNotification<P = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: P;
}

export interface RpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  id: number;
  result: R;
}

export interface RpcFailure {
  jsonrpc: "2.0";
  id: number | null;
  error: RpcError;
}

export type RpcResponse<R = unknown> = RpcSuccess<R> | RpcFailure;

export interface RpcError {
  code: number;
  message: string;
  data?: RpcErrorData;
}

/** JSON-RPC error codes used by the CLI. */
export const RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** The request was cancelled with `$/cancel` (or the CLI is shutting down). */
  cancelled: -32800,
  /** The operation failed; `data.name` says how. */
  failed: -32000,
  /**
   * `upload` with `publish: true` was refused: name detection (NER) didn't run on the prepared
   * trace and the user didn't turn it off (`data.nerStatus` says why). Offer to download the
   * models (`redaction.download`, then `prepare` again), to publish without name detection
   * (`prepare` again with `ner: false`), or to upload a private draft. Older CLIs never send it.
   * With `data.nerStatus: "partial"` NER ran but the trace had more text than it scans: offer to
   * publish anyway (`prepare` again with `allowPartialNer: true`) or a private draft.
   */
  nerRequired: -32001,
} as const;

/** Which failure it was, so clients can react without parsing messages. */
export type RpcErrorName =
  | "NotLoggedInError"
  | "UnauthorizedError"
  | "UpgradeRequiredError"
  | "TermsRequiredError"
  | "ConsentRequiredError"
  | "BlockedTraceError"
  | "NerRequiredForPublishError"
  | "NetworkError"
  | "ApiRequestError"
  | "DeviceFlowError"
  | "TracesError"
  | "ProtocolError"
  | "CancelledError"
  | "Error";

export interface RpcErrorData {
  name: RpcErrorName;
  /** The exit code the CLI would have used for this failure. */
  exitCode?: number;
  /** HTTP status and error code, for API errors. */
  status?: number;
  code?: string;
  /**
   * Why name detection didn't run, for `NerRequiredForPublishError`; `partial`: it ran, but the
   * trace had more text than it scans.
   */
  nerStatus?: NerStatus | "failed" | "partial";
}

// ------------------------------------------------------------------ shared shapes

export type Strength = "low" | "high";

export type SessionState = "new" | "uploaded" | "changed" | "active";

export type NerStatus = "disabled" | "loaded" | "unavailable" | "not-downloaded" | "declined";

export interface TermsLinks {
  terms: string;
  disclaimer: string;
  privacy: string;
  /** Account settings, where the Terms can also be accepted in the browser. */
  account: string;
}

export interface RiskFlag {
  code: string;
  severity: "info" | "warn" | "high";
  message: string;
}

/** A value that survived redaction (masked: never the full value). */
export interface BlockedFinding {
  category: string;
  rule: string;
  field: string;
  preview: string;
}

/** The last upload of this session from this machine. */
export interface PreviousUpload {
  traceId: string;
  /** Whether it was published (otherwise a private draft). */
  published: boolean;
  uploadedAt: string;
  /**
   * The session's content and the redaction settings (redactor version, NER, strength, identity
   * hints and deny/allow lists) are the same as then: uploading again only repeats it, unless
   * the earlier upload was a draft and this one publishes.
   */
  sameContent: boolean;
}

// ------------------------------------------------------------------ methods

export interface InitializeParams {
  protocolVersion: number;
  /** Who is driving the CLI, e.g. `{ name: "traces-code", version: "0.2.0" }` (for logs). */
  client: { name: string; version: string };
}

export interface InitializeResult {
  protocolVersion: number;
  cliVersion: string;
  /** e.g. "redact@0.2.0" */
  redactorVersion: string;
  /** The traces.host origin this CLI talks to (`--api`, `TRACES_API_URL` or the default). */
  apiOrigin: string;
}

export interface AuthStatusResult {
  loggedIn: boolean;
  kind: "oauth" | "api_key" | "env" | null;
  /** The account, or null when signed out or traces.host couldn't be reached. */
  username: string | null;
}

/** Sent while `auth.login` waits for the user to approve the code in a browser. */
export interface AuthPromptParams {
  /** The `auth.login` request this belongs to. */
  id: number;
  userCode: string;
  /** Open this (it already includes the code when the server supports it). */
  url: string;
  expiresAt: string;
}

export interface AuthLoginResult {
  username: string;
}

export interface SessionsResolveParams {
  /** `agent:id`, an id, a unique prefix (4+ characters) or a session file path. */
  session: string;
  agent?: string;
}

export interface SessionInfo {
  agent: string;
  sessionId: string;
  /** Display-redacted. */
  title: string;
  /** Display-redacted project name. */
  project: string;
  messageCount: number;
  updatedAt: string | null;
  state: SessionState;
}

export interface RedactionParams {
  /** Overrides `strength` from redact.toml. */
  strength?: Strength;
  /** `false` skips NER for this run, like `--no-ner`. */
  ner?: boolean;
}

export interface RedactionStatusResult {
  strength: Strength;
  /** NER is wanted (redact.toml `ner` and the request). */
  nerEnabled: boolean;
  /** The user declined this strength's download before; it isn't offered again by default. */
  declined: boolean;
  /** Local NER can run on this system at all. */
  available: boolean;
  /** What the strength's models find, for prompts. */
  detects: string;
  models: { name: string; approxMb: number; cached: boolean; note: string | null }[];
}

export interface RedactionDownloadResult {
  ner: NerStatus;
  warnings: string[];
}

export interface PrepareParams extends RedactionParams {
  session: string;
  agent?: string;
  /** Trace title (single session; redacted like everything else). */
  title?: string;
  /**
   * Publishing is allowed even though the trace had more text than NER scans (`ner.partial`).
   * Send it only to a CLI that reported `ner.partial`: older CLIs reject unknown params.
   */
  allowPartialNer?: boolean;
}

export interface PrepareResult {
  /** Pass to `upload`; the CLI holds the redacted trace until `release`. */
  prepareId: string;
  /** `agent:sessionId` */
  sessionKey: string;
  /** Redacted title. */
  title: string;
  messageCount: number;
  /** Values replaced, by category. */
  counts: Record<string, number>;
  riskFlags: RiskFlag[];
  /** A likely secret survived redaction: the CLI refuses to upload it. */
  blocked: boolean;
  findings: BlockedFinding[];
  /**
   * `optOut`: the user turned NER off on purpose (`ner: false` or redact.toml), so publishing
   * without it is allowed. Absent from older CLIs.
   */
  ner: {
    status: NerStatus;
    backend: string | null;
    optOut?: boolean;
    /**
     * NER ran, but the trace had more text than it scans (risk flag `ner_budget_exceeded`):
     * publishing needs `allowPartialNer`. Absent from older CLIs.
     */
    partial?: boolean;
  };
  /**
   * Publishing this prepared trace would be refused (`RPC_ERROR.nerRequired`): name detection
   * didn't run or failed and the user didn't opt out, or it didn't cover the whole trace
   * (`ner.partial`) and the request didn't pass `allowPartialNer`. Drafts upload either way. Absent (treat as
   * false) from older CLIs, which don't enforce it.
   */
  nerRequiredForPublish?: boolean;
  /** Redaction and parser warnings (e.g. why NER didn't run). */
  warnings: string[];
  previous: PreviousUpload | null;
}

export interface ConsentStatusParams {
  /** Include the Terms check, which publishing needs (needs a login). */
  publish: boolean;
}

export interface ConsentStatusResult {
  disclaimerAccepted: boolean;
  /** Show this before asking to accept the disclaimer. */
  disclaimerText: string;
  /** The Terms to accept before publishing, or null when none are needed. */
  terms: { version: string | null; links: TermsLinks } | null;
}

export interface AcceptTermsParams {
  /** The version from `consent.status`. */
  version: string | null;
}

export interface UploadParams {
  prepareId: string;
  /** Publish under CC0-1.0 instead of creating a private draft. */
  publish: boolean;
  /** `owner/name`, a collection URL or an id you own or contribute to. */
  collection?: string;
}

export interface UploadResult {
  traceId: string;
  /** The trace's status on traces.host: usually "draft" or "published". */
  status: string;
  url: string;
  isUpdate: boolean;
  /** Processing didn't finish in time; the link still works. */
  timedOut: boolean;
  lastError: string | null;
  /** `owner/name` it went into, when `collection` was given and the server took it. */
  collection: string | null;
  /** One-line human summary, as the CLI prints it. */
  summary: string;
}

export interface PrepareRef {
  prepareId: string;
}

// biome-ignore lint/complexity/noBannedTypes: methods without parameters take `{}`.
type None = {};

/** Every method: its params and its result. */
export interface Methods {
  initialize: { params: InitializeParams; result: InitializeResult };
  "auth.status": { params: None; result: AuthStatusResult };
  "auth.login": { params: None; result: AuthLoginResult };
  "sessions.resolve": { params: SessionsResolveParams; result: SessionInfo };
  "redaction.status": { params: RedactionParams; result: RedactionStatusResult };
  "redaction.download": { params: RedactionParams; result: RedactionDownloadResult };
  prepare: { params: PrepareParams; result: PrepareResult };
  "consent.status": { params: ConsentStatusParams; result: ConsentStatusResult };
  "consent.acceptDisclaimer": { params: None; result: None };
  "consent.acceptTerms": { params: AcceptTermsParams; result: None };
  upload: { params: UploadParams; result: UploadResult };
  release: { params: PrepareRef; result: None };
  /** Cancels whatever is still running, answers, and exits. Closing stdin does the same. */
  shutdown: { params: None; result: None };
}

export type MethodName = keyof Methods;
export type MethodParams<M extends MethodName> = Methods[M]["params"];
export type MethodResult<M extends MethodName> = Methods[M]["result"];

// ------------------------------------------------------------------ notifications

/** Progress of a running request (`id`). */
export type ProgressParams = { id: number } & (
  | { phase: "parse" | "redact" }
  | { phase: "download"; done: number; total: number | null }
  | {
      phase: "compress" | "create" | "upload" | "complete" | "processing" | "done";
      /** 0..1 across the whole upload. */
      fraction: number;
      bytesSent?: number;
      bytesTotal?: number;
    }
);

/** Notifications the CLI sends. */
export interface ServerNotifications {
  "$/progress": ProgressParams;
  "auth.prompt": AuthPromptParams;
}

/** Notifications the CLI accepts. */
export interface ClientNotifications {
  /** Cancels request `id`; it then fails with `RPC_ERROR.cancelled`. */
  "$/cancel": { id: number };
}
