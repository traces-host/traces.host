/**
 * Webhook alerts (docs/plans/BETA_READINESS_PLAN.md I3, decision 21): one post per new issue
 * and per regression to a Discord- or Slack-style incoming webhook. The body carries the text
 * as both `content` (Discord) and `text` (Slack); each ignores the other's field.
 */
import type { IssueRow } from "./db/schema.js";

export const ALERT_TIMEOUT_MS = 5_000;

const MAX_FIELD_CHARS = 300;

/**
 * Neutralises mentions and Slack control sequences: `&`, `<` and `>` become entities (Slack
 * would read `<!channel>` or `<url|text>`), and `@` gets a zero-width space after it (Discord).
 * Enough for text we set (service names); reporter text goes through `code()`.
 */
function plain(s: string): string {
  return s
    .slice(0, MAX_FIELD_CHARS)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "@​");
}

/**
 * Text a reporter controls (titles, culprits, releases; anyone can send some through
 * `POST /api/errors/client`), as inline code so neither Discord nor Slack renders Markdown in
 * it: a masked link like `[click](https://evil)` would otherwise show in the ops channel as a
 * link with innocent text. A backtick would close the span, so it becomes `'`; a newline would
 * end it, so whitespace runs become one space. `plain()` still applies inside.
 */
export function code(s: string): string {
  const text = plain(s.replace(/`/g, "'").replace(/\s+/g, " ").trim());
  return text ? `\`${text}\`` : "(empty)";
}

export function alertText(
  issue: IssueRow,
  kind: "new" | "regression",
  release: string | null,
  publicUrl: string | null,
): string {
  const head = kind === "new" ? "New error" : "Regression (was resolved)";
  const lines = [
    `${head} in ${plain(issue.service)}${release ? ` (release ${code(release)})` : ""}`,
    code(issue.title),
  ];
  if (issue.culprit) lines.push(code(issue.culprit));
  if (publicUrl) lines.push(`${publicUrl}/issues/${issue.id}`);
  return lines.join("\n");
}

/** The one alert sent after a window that hit `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR`. */
export function suppressedText(
  w: { service: string; suppressed: number; cap: number; from: Date; to: Date },
  publicUrl: string | null,
): string {
  const time = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const n = w.suppressed;
  const lines = [
    `Alert cap reached in ${plain(w.service)}: ${n} more alert${n === 1 ? " was" : "s were"} ` +
      `skipped between ${time(w.from)} and ${time(w.to)} (cap ${w.cap} per hour)`,
  ];
  if (publicUrl) lines.push(`${publicUrl}/?service=${encodeURIComponent(w.service)}`);
  return lines.join("\n");
}

/** Posts one alert. Resolves true when the webhook accepted it; never throws. */
export async function postAlert(
  doFetch: typeof fetch,
  url: string,
  text: string,
): Promise<boolean> {
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: text, text, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
    await res.arrayBuffer().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}
