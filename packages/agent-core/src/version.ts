import type { AgentId } from "@traces-host/format";

/** Keep in sync with package.json (checked by test/version.test.ts). */
export const AGENT_CORE_VERSION = "0.1.0";

/** Recorded in every trace's `source.parser_version`. */
export const PARSER_VERSION = `agent-core@${AGENT_CORE_VERSION}`;

/** Agent id on traces.host (`source.agent`, upload `agent`). */
export const AGENT_ID = "traces-code" satisfies AgentId;
