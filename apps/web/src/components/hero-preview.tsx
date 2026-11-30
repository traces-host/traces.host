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
      className="pointer-events-none overflow-hidden rounded-xl border border-border bg-bg text-left shadow-overlay select-none"
    >
      <div className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-xs text-fg-subtle">
        <AgentBadge agent="claude-code" className="text-fg-muted" />
        <span className="text-border-strong">·</span>
        <span className="truncate">Fix the flaky session test</span>
      </div>
      <div className="flex flex-col gap-3 p-4 text-[13px] leading-5">
        <div className="rounded-lg border border-border bg-bg-subtle px-3 py-2">
          <p className="mb-0.5 font-medium">User</p>
          <p className="text-fg-muted">
            The session test fails about one run in five. Find out why and make it deterministic.
          </p>
        </div>
        <div className="flex flex-col gap-1.5 px-0.5">
          <p className="font-medium">Assistant</p>
          <p className="text-fg-muted">Let me reproduce it first, then read the session helper.</p>
          {TOOLS.map((t) => (
            <div
              key={t.name + t.arg}
              className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5"
            >
              <ChevronRightIcon className="h-3.5 w-3.5 text-fg-subtle" />
              <span className="font-mono text-xs font-medium">{t.name}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-subtle">
                {t.arg}
              </span>
              <CheckIcon className="h-3.5 w-3.5 text-success" />
            </div>
          ))}
          <div className="rounded-md border border-border bg-code px-3 py-2 font-mono text-xs text-fg-muted">
            <p>
              <span className="text-fg-subtle">$</span> git log -1 --format=%ae
            </p>
            <p>
              <RichText text="[REDACTED_EMAIL_1]" />
            </p>
          </div>
          <p className="text-fg-muted">
            The expiry check read the wall clock. I injected a clock so the test controls time.
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-border bg-bg-subtle px-4 py-2 text-xs text-fg-subtle tabular-nums">
        <span>48k tokens</span>
        <span className="text-border-strong">·</span>
        <span>3 tool calls</span>
        <span className="text-border-strong">·</span>
        <span>1 redaction</span>
      </div>
    </div>
  );
}
