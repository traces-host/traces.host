/**
 * Webhook alerts (docs/plans/BETA_READINESS_PLAN.md I3, decision 21): one post per new issue
 * and per regression to a Discord- or Slack-style incoming webhook. The body carries the text
 * as both `content` (Discord) and `text` (Slack); each ignores the other's field.
 */
import type { IssueRow } from "./db/schema.js";

export const ALERT_TIMEOUT_MS = 5_000;

/** Neutralises mentions and Slack control sequences in issue text. */
function plain(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "@​")
    .slice(0, 300);
}

export function alertText(
  issue: IssueRow,
  kind: "new" | "regression",
  release: string | null,
  publicUrl: string | null,
): string {
  const head = kind === "new" ? "New error" : "Regression (was resolved)";
  const lines = [
    `${head} in ${plain(issue.service)}${release ? ` (release ${plain(release)})` : ""}`,
    plain(issue.title),
  ];
  if (issue.culprit) lines.push(plain(issue.culprit));
  if (publicUrl) lines.push(`${publicUrl}/issues/${issue.id}`);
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
