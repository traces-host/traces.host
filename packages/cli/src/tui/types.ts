import type { AgentId } from "@traces-host/format";
import type { SessionRef } from "@traces-host/parsers";
import type { DevicePrompt } from "../api/oauth.js";
import type { CollectionChoice } from "../core/collections.js";
import type { NerModelInfo, PreparedTrace } from "../core/redaction.js";
import type { DisplaySummary, SessionState } from "../core/sessions.js";
import type { TermsLinks } from "../core/terms.js";
import type { UploadProgress, UploadResult } from "../core/upload.js";

export type NerReadiness = "ready" | "needs-download" | "off";

/** Everything the TUI needs from the outside world (real implementation in deps.ts; faked in tests). */
export interface TuiDeps {
  loadSessions(): Promise<SessionRef[]>;
  summarize(ref: SessionRef): Promise<DisplaySummary>;
  sessionState(ref: SessionRef): SessionState;
  /** Whether the NER model must be downloaded before redacting (asks the user once). */
  nerReadiness(): Promise<NerReadiness>;
  /** Loads redaction inputs; `allowDownload` answers the NER download prompt. */
  initRedaction(
    allowDownload: boolean,
    onProgress: (done: number, total: number | null) => void,
  ): Promise<void>;
  prepare(ref: SessionRef): Promise<PreparedTrace>;
  isLoggedIn(): Promise<boolean>;
  login(onPrompt: (p: DevicePrompt) => void): Promise<void>;
  disclaimerAccepted(): Promise<boolean>;
  acceptDisclaimer(): Promise<void>;
  /**
   * Checked before publishing: links to show when the current Terms must be accepted first, or
   * null when they already are (or the server doesn't enforce them).
   */
  termsToAccept?(): Promise<TermsLinks | null>;
  /** Accepts the Terms version reported by the last `termsToAccept` call. */
  acceptTerms?(): Promise<void>;
  upload(
    p: PreparedTrace,
    publish: boolean,
    onProgress: (p: UploadProgress) => void,
    collection?: CollectionChoice | null,
  ): Promise<UploadResult>;
  /** Collections the user can upload into (offered on the confirm screen when logged in). */
  listCollections?(): Promise<CollectionChoice[]>;
  /** Preselected by `--collection`. */
  initialCollection?: CollectionChoice | null;
  /** Shown in the picker header when relevant (Claude Code transcript retention). */
  notice?: string | null;
  /** The NER model offered on the download screen (default: the small model). */
  nerModel?: NerModelInfo;
  initialAgent?: AgentId | null;
  initialPublish?: boolean;
  /** Override the clock (tests). */
  now?: () => number;
}

export interface SessionRow {
  ref: SessionRef;
  key: string;
  state: SessionState;
}
