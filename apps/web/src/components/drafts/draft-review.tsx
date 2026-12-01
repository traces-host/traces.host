"use client";

import type { TraceDetail } from "@traces-host/api-contract";
import type { Trace } from "@traces-host/format";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { TraceViewer } from "@/components/trace/trace-viewer";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { PencilIcon, XIcon } from "@/components/ui/icons";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";

export const MANUAL_REDACTION = {
  minChars: 4,
  maxChars: 2000,
  maxPerRequest: 100,
} as const;

/** Validates/normalizes a text selection for "Redact selection" (exported for tests). */
export function normalizeSelection(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  const value = raw.trim();
  if (!value) return { ok: false, reason: "Select some text first." };
  if (value.length < MANUAL_REDACTION.minChars)
    return {
      ok: false,
      reason: `Select at least ${MANUAL_REDACTION.minChars} characters (short strings would match too much).`,
    };
  if (value.length > MANUAL_REDACTION.maxChars)
    return {
      ok: false,
      reason: `Selections are limited to ${MANUAL_REDACTION.maxChars} characters; redact in smaller pieces.`,
    };
  return { ok: true, value };
}

/** Parses a comma/space separated tag input into valid tags (exported for tests). */
export function parseTags(input: string): { tags: string[]; invalid: string[] } {
  const tags: string[] = [];
  const invalid: string[] = [];
  for (const raw of input.split(/[,\s]+/)) {
    const t = raw.trim().toLowerCase().replace(/^#/, "");
    if (!t) continue;
    if (/^[a-z0-9][a-z0-9-]*$/.test(t) && t.length <= 50) {
      if (!tags.includes(t)) tags.push(t);
    } else invalid.push(raw);
  }
  return { tags, invalid };
}

/** Refreshes the server component every few seconds while the trace is processing. */
export function AutoRefresh({ intervalMs = 3000 }: { intervalMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(t);
  }, [router, intervalMs]);
  return null;
}

/** Title / description / tags (PATCH /api/v1/traces/:id). */
export function DraftDetailsForm({ trace, disabled }: { trace: TraceDetail; disabled?: boolean }) {
  const [title, setTitle] = useState(trace.title);
  const [description, setDescription] = useState(trace.description ?? "");
  const [tags, setTags] = useState(trace.tags.join(", "));
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();
  const parsed = parseTags(tags);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (parsed.invalid.length) return;
    if (parsed.tags.length > 10) {
      toast({ title: "At most 10 tags", tone: "error" });
      return;
    }
    setBusy(true);
    try {
      await api(`/traces/${encodeURIComponent(trace.id)}`, {
        method: "PATCH",
        body: {
          title: title.trim() || trace.title,
          description: description.trim() || null,
          tags: parsed.tags,
        },
      });
      toast({ title: "Saved", tone: "success" });
      router.refresh();
    } catch (err) {
      toast({ title: "Save failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="d-title">Title</Label>
        <Input
          id="d-title"
          required
          maxLength={300}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={disabled}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="d-desc">Description</Label>
        <Textarea
          id="d-desc"
          maxLength={5000}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          disabled={disabled}
          placeholder="What was the task? What went well or badly?"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="d-tags">Tags</Label>
        <Input
          id="d-tags"
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          disabled={disabled}
          placeholder="refactor, debugging, rust"
          aria-invalid={parsed.invalid.length > 0 || undefined}
          aria-describedby="d-tags-hint"
        />
        <FieldHint
          id="d-tags-hint"
          className={parsed.invalid.length ? "text-danger-text" : undefined}
        >
          {parsed.invalid.length
            ? `Invalid: ${parsed.invalid.join(", ")} (lowercase letters, digits and dashes)`
            : "Up to 10, lowercase letters, digits and dashes."}
        </FieldHint>
      </div>
      <div>
        <Button
          type="submit"
          variant="outline"
          size="sm"
          loading={busy}
          disabled={disabled || parsed.invalid.length > 0}
        >
          Save details
        </Button>
      </div>
    </form>
  );
}

/**
 * Conversation with "select text → Redact selection". Pending strings are applied together with
 * PATCH { redactStrings }, which writes a new revision server-side (old blobs are deleted). The
 * server remembers the strings and redacts them in later uploads of the session too.
 *
 * `reviewPending` shows the owner's pending revision (an update waiting for review) instead; a
 * redaction there applies to both the live version and the pending one.
 */
export function RedactableConversation({
  trace,
  initial,
  editable,
  reviewPending = false,
  remembersRedactions = false,
}: {
  trace: TraceDetail;
  initial: Trace | null;
  editable: boolean;
  reviewPending?: boolean;
  /** The server re-applies manual redactions to later uploads (SECRETS_ENCRYPTION_KEY is set). */
  remembersRedactions?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  const readSelection = useCallback(() => {
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    const el = containerRef.current;
    if (!sel || sel.rangeCount === 0 || !el) return setSelection("");
    const range = sel.getRangeAt(0);
    if (!el.contains(range.commonAncestorContainer)) return setSelection("");
    setSelection(sel.toString());
  }, []);

  useEffect(() => {
    if (!editable) return;
    document.addEventListener("selectionchange", readSelection);
    return () => document.removeEventListener("selectionchange", readSelection);
  }, [editable, readSelection]);

  function addSelection() {
    const r = normalizeSelection(selection);
    if (!r.ok) {
      toast({ title: "Can't redact that", description: r.reason, tone: "error" });
      return;
    }
    if (pending.length >= MANUAL_REDACTION.maxPerRequest) {
      toast({ title: "Apply the pending redactions first", tone: "error" });
      return;
    }
    setPending((p) => (p.includes(r.value) ? p : [...p, r.value]));
    window.getSelection()?.removeAllRanges();
    setSelection("");
  }

  async function apply() {
    if (!pending.length) return;
    setBusy(true);
    const before = trace.redactionCounts.manual ?? 0;
    try {
      const updated = await api<TraceDetail>(`/traces/${encodeURIComponent(trace.id)}`, {
        method: "PATCH",
        body: { redactStrings: pending },
      });
      const added = (updated.redactionCounts.manual ?? 0) - before;
      setPending([]);
      toast(
        reviewPending
          ? {
              title: `Applied ${pending.length} redaction${pending.length === 1 ? "" : "s"}`,
              description:
                "Saved to the current version and the update. If nothing changed, the selection didn't match the stored text verbatim; try a shorter piece.",
              tone: "success",
            }
          : added > 0
            ? {
                title: `Redacted ${added} occurrence${added === 1 ? "" : "s"}`,
                description: "A new revision was saved.",
                tone: "success",
              }
            : {
                title: "No exact matches",
                description:
                  "The selection didn't match the stored text verbatim (formatting can differ). Try a shorter piece, e.g. inside one line.",
                tone: "error",
              },
      );
      router.refresh();
    } catch (err) {
      toast({ title: "Redaction failed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  const sel = selection.trim();

  return (
    <div className="flex flex-col gap-3">
      {editable ? (
        <Callout tone="neutral" icon={<PencilIcon />}>
          <p>
            Select text anywhere in the conversation to redact it. Every exact occurrence (messages,
            tool input and output, subagents) becomes{" "}
            <code className="font-mono text-[13px] text-fg">[REDACTED_MANUAL_n]</code>
            {reviewPending ? ", in this update and in the current version." : "."}
            {remembersRedactions ? " Later uploads of this session are redacted the same way." : ""}
          </p>
        </Callout>
      ) : null}
      <div ref={containerRef}>
        <TraceViewer
          traceId={trace.id}
          initial={initial}
          revision={reviewPending ? (trace.pendingRevision ?? trace.revision) : trace.revision}
          pending={reviewPending}
          redactionNav
        />
      </div>
      {editable && (sel || pending.length) ? (
        <section
          aria-label="Manual redaction"
          className="sticky bottom-4 z-30 flex flex-wrap items-center gap-2 rounded-lg bg-bg p-3 shadow-overlay animate-fade-in"
        >
          {sel ? (
            <>
              <span className="min-w-0 flex-1 truncate text-sm text-fg-muted">
                Selected{" "}
                <span className="font-mono text-[13px] text-fg">
                  {sel.length > 80 ? `${sel.slice(0, 80)}…` : sel}
                </span>
              </span>
              <Button
                size="sm"
                variant="outline"
                onMouseDown={(e) => e.preventDefault()}
                onClick={addSelection}
              >
                Redact selection
              </Button>
            </>
          ) : (
            <span className="flex-1 text-sm text-fg-muted">
              {pending.length} pending redaction{pending.length === 1 ? "" : "s"}
            </span>
          )}
          {pending.length ? (
            <>
              <ul className="flex w-full flex-wrap gap-1.5" aria-label="Pending redactions">
                {pending.map((p) => (
                  <li
                    key={p}
                    className="inline-flex h-6 max-w-full items-center gap-1 rounded-[5px] bg-danger-subtle pr-1 pl-2 font-mono text-xs text-danger-text"
                  >
                    <span className="truncate">{p.length > 40 ? `${p.slice(0, 40)}…` : p}</span>
                    <button
                      type="button"
                      aria-label={`Remove pending redaction ${p.slice(0, 40)}`}
                      className="rounded p-0.5 hover:bg-danger/10"
                      onClick={() => setPending((cur) => cur.filter((x) => x !== p))}
                    >
                      <XIcon className="h-3 w-3" />
                    </button>
                  </li>
                ))}
              </ul>
              <div className="flex w-full justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => setPending([])} disabled={busy}>
                  Discard
                </Button>
                <Button size="sm" variant="danger" onClick={apply} loading={busy}>
                  Apply {pending.length} redaction{pending.length === 1 ? "" : "s"}
                </Button>
              </div>
            </>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
