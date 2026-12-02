/**
 * New-account rules (docs/plans/BETA_READINESS_PLAN.md G3): accounts whose GitHub account is
 * young get their own inference limits (`inference.ts`) and may earn less credit (`credit.ts`).
 */
import type { InferenceSettingsRow } from "../db/schema.js";

export const DAY_MS = 86_400_000;

/**
 * Whether new-account rules apply (docs/plans/BETA_READINESS_PLAN.md G3): a threshold is set and
 * the GitHub account is younger than it, or its age is unknown (not looked up yet, or GitHub had
 * no answer).
 */
export function isNewAccount(
  settings: Pick<InferenceSettingsRow, "newAccountMinGithubAgeDays">,
  githubCreatedAt: Date | null,
  now: Date,
): boolean {
  const days = settings.newAccountMinGithubAgeDays;
  if (days === null || days === undefined) return false;
  if (!githubCreatedAt) return true;
  return now.getTime() - githubCreatedAt.getTime() < days * DAY_MS;
}
