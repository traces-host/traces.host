import { RANKING } from "./constants.js";

export type VoteEligibility =
  | { ok: true }
  | {
      ok: false;
      code: "banned" | "github_unknown" | "github_too_new" | "account_too_new";
      reason: string;
    };

/** GitHub account ≥ 30 days, traces.host account ≥ 72 h, not banned (PLAN §13). */
export function canUserVote(
  u: { bannedAt: Date | null; githubCreatedAt: Date | null; createdAt: Date },
  now: Date,
): VoteEligibility {
  const { minGithubAgeDays, minSiteAgeHours } = RANKING.eligibility;
  if (u.bannedAt) return { ok: false, code: "banned", reason: "Your account is banned" };
  if (!u.githubCreatedAt)
    return {
      ok: false,
      code: "github_unknown",
      reason: "GitHub account age has not been verified yet",
    };
  if (now.getTime() - u.githubCreatedAt.getTime() < minGithubAgeDays * 86_400_000)
    return {
      ok: false,
      code: "github_too_new",
      reason: `GitHub account must be at least ${minGithubAgeDays} days old`,
    };
  if (now.getTime() - u.createdAt.getTime() < minSiteAgeHours * 3_600_000)
    return {
      ok: false,
      code: "account_too_new",
      reason: `Account must be at least ${minSiteAgeHours} hours old to vote`,
    };
  return { ok: true };
}
