import type { REPORT_REASONS } from "@traces-host/api-contract";

export type ReportReason = (typeof REPORT_REASONS)[number];

/** Human labels for report reasons (report dialog and admin queue). */
export const REPORT_REASON_LABELS: Record<ReportReason, string> = {
  pii_leak: "Personal information leak",
  secret_leak: "Secret / credential leak",
  low_quality: "Low quality",
  spam: "Spam",
  malicious: "Malicious content",
  other: "Other",
};
