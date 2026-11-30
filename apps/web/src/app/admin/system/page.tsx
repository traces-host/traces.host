import { RANKING } from "@traces-host/core-server";
import { PRICES_GENERATED_AT, PRICING_VERSION } from "@traces-host/pricing";
import { QUALITY_SCORER_VERSION } from "@traces-host/quality";
import type { Metadata } from "next";
import {
  RecomputePricingButton,
  RescoreQualityButton,
  VoidTraceVotesButton,
} from "@/components/admin/admin-actions";
import { SettingsSection } from "@/components/settings/section";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "System · Admin", robots: { index: false } };

export default async function AdminSystemPage() {
  await requirePageUser("/admin/system", { admin: true });
  return (
    <div className="flex flex-col gap-8 pt-4">
      <SettingsSection
        id="pricing-h"
        title="Cost estimates"
        description="Traces priced with an older price list are re-estimated daily. Run it now after a deploy that refreshed prices."
      >
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 rounded-lg border border-border bg-bg-subtle px-4 py-3 text-sm">
          <dt className="text-fg-muted">Price list</dt>
          <dd>{PRICES_GENERATED_AT}</dd>
          <dt className="text-fg-muted">Version</dt>
          <dd className="truncate font-mono text-xs leading-5">{PRICING_VERSION}</dd>
        </dl>
        <RecomputePricingButton />
      </SettingsSection>
      <SettingsSection
        id="quality-h"
        title="Content quality estimates"
        description="Traces scored by an older scorer version are re-scored daily. Run it now after a deploy that changed the scorer."
      >
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 rounded-lg border border-border bg-bg-subtle px-4 py-3 text-sm">
          <dt className="text-fg-muted">Scorer version</dt>
          <dd className="font-mono text-xs leading-5">{QUALITY_SCORER_VERSION}</dd>
          <dt className="text-fg-muted">Weight in ranking</dt>
          <dd>
            {RANKING.content.beta === 0
              ? "0 (shadow mode: shown, not used for ranking)"
              : String(RANKING.content.beta)}
          </dd>
        </dl>
        <RescoreQualityButton />
      </SettingsSection>
      <SettingsSection
        id="votes-h"
        title="Votes"
        description="For vote manipulation on a trace that isn't in the report queue. To void everything a user has cast, use the menu on their row under Users."
      >
        <VoidTraceVotesButton />
      </SettingsSection>
    </div>
  );
}
