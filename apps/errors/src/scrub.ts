/**
 * Ingest-side scrubbing (docs/plans/BETA_READINESS_PLAN.md I3): the reporter already applies
 * C7's rules, and the tracker applies them again so a sender that skipped them (or an older
 * one) can't store SQL parameters. Messages and stacks lose drizzle's `params:` suffix and
 * quoted values of Postgres data exceptions; value-bearing and secret-looking tags are dropped;
 * paths and frame files lose their query strings.
 */
import {
  cleanFile,
  cleanPath,
  cleanTags,
  type ExceptionInfo,
  type IngestEvent,
  scrubErrorText,
} from "@traces-host/core-server/errors";

/** The stack's header repeats the message; scrub it with the same rules. */
function scrubStack(stack: string, code: string | undefined): string {
  const i = stack.indexOf("\n    at ");
  if (i === -1) return scrubErrorText(stack, code);
  return scrubErrorText(stack.slice(0, i), code) + stack.slice(i);
}

function scrubException(ex: ExceptionInfo): ExceptionInfo {
  const out: ExceptionInfo = {
    type: ex.type,
    message: scrubErrorText(ex.message, ex.code),
    frames: ex.frames.map((f) => (f.file ? { ...f, file: cleanFile(f.file) } : f)),
  };
  if (ex.code !== undefined) out.code = ex.code;
  if (ex.stack !== undefined) out.stack = scrubStack(ex.stack, ex.code);
  if (ex.cause) out.cause = scrubException(ex.cause);
  return out;
}

/** The innermost Postgres data-exception code in the chain, which can quote a value. */
function dataExceptionCode(ex: ExceptionInfo | undefined): string | undefined {
  let code: string | undefined;
  for (let e = ex; e; e = e.cause) if (e.code?.startsWith("22")) code = e.code;
  return code;
}

export function scrubEvent(event: IngestEvent): IngestEvent {
  const out: IngestEvent = {
    ...event,
    // The top message often repeats a cause's message (`label: cause message`).
    message: scrubErrorText(event.message, dataExceptionCode(event.exception)),
  };
  if (event.exception) out.exception = scrubException(event.exception);
  if (event.context) {
    const { tags, path, ...rest } = event.context;
    const context: NonNullable<IngestEvent["context"]> = { ...rest };
    if (path) context.path = cleanPath(path);
    const cleaned = cleanTags(tags);
    if (cleaned) context.tags = cleaned;
    out.context = context;
  }
  return out;
}
