import { RichText } from "@/components/trace/redaction-chip";
import { AgentBadge } from "@/components/trace/trace-card";
import { CheckIcon, ChevronRightIcon } from "@/components/ui/icons";

const TOOLS = [
  { name: "Bash", arg: "pnpm vitest run auth --repeat 20" },
  { name: "Read", arg: "src/auth/session.ts" },
  { name: "Edit", arg: "src/auth/session.ts" },
];

/**
 * Static illustration of a trace for the landing page, built from the same pieces as the real
 * viewer. Decorative: the surrounding copy carries the meaning.
 */
export function HeroPreview() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none overflow-hidden rounded-lg bg-surface-container-low text-left shadow-elevation-3 select-none"
    >
      <div className="flex items-center gap-2 border-b border-outline-variant px-4 py-2.5 text-body-small text-on-surface-subtle">
        <AgentBadge agent="claude-code" className="text-on-surface-variant" />
        <span className="text-outline">·</span>
        <span className="truncate">Fix the flaky session test</span>
      </div>
      <div className="flex flex-col gap-3 p-4 text-body-medium">
        <div className="rounded-md bg-surface-container-highest px-3 py-2">
          <p className="mb-0.5 text-title-small">User</p>
          <p className="text-on-surface-variant">
            The session test fails about one run in five. Find out why and make it deterministic.
          </p>
        </div>
        <div className="flex flex-col gap-1.5 px-0.5">
          <p className="text-title-small">Assistant</p>
          <p className="text-on-surface-variant">
            Let me reproduce it first, then read the session helper.
          </p>
          {TOOLS.map((t) => (
            <div
              key={t.name + t.arg}
              className="flex items-center gap-2 rounded-sm border border-outline-variant px-2.5 py-1.5"
            >
              <ChevronRightIcon className="h-3.5 w-3.5 text-on-surface-subtle" />
              <span className="font-mono text-label-medium">{t.name}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-body-small text-on-surface-subtle">
                {t.arg}
              </span>
              <CheckIcon className="h-3.5 w-3.5 text-success" />
            </div>
          ))}
          <div className="rounded-sm bg-surface-container-highest px-3 py-2 font-mono text-body-small text-on-surface-variant">
            <p>
              <span className="text-on-surface-subtle">$</span> git log -1 --format=%ae
            </p>
            <p>
              <RichText text="[REDACTED_EMAIL_1]" />
            </p>
          </div>
          <p className="text-on-surface-variant">
            The expiry check read the wall clock. I injected a clock so the test controls time.
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-outline-variant bg-surface-container px-4 py-2 text-body-small text-on-surface-subtle tabular-nums">
        <span>48k tokens</span>
        <span className="text-outline">·</span>
        <span>3 tool calls</span>
        <span className="text-outline">·</span>
        <span>1 redaction</span>
      </div>
    </div>
  );
}
