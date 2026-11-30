import { clerkClient } from "@clerk/nextjs/server";
import { DEVICE_FLOW } from "@traces-host/core-server";
import { ApiKeyList, type ApiKeyRow, CreateApiKeyForm } from "@/components/settings/api-keys";
import { SettingsSection } from "@/components/settings/section";
import { Callout } from "@/components/ui/callout";
import { ChevronRightIcon } from "@/components/ui/icons";
import { requirePageUser } from "@/server/pages";

async function listKeys(clerkUserId: string): Promise<{ keys: ApiKeyRow[]; error: string | null }> {
  try {
    const client = await clerkClient();
    const res = await client.apiKeys.list({
      subject: clerkUserId,
      includeInvalid: true,
      limit: 100,
    });
    return {
      keys: res.data.map((k) => ({
        id: k.id,
        name: k.name,
        description: k.description,
        createdAt: k.createdAt,
        lastUsedAt: k.lastUsedAt,
        expiration: k.expiration,
        revoked: k.revoked,
        expired: k.expired,
      })),
      error: null,
    };
  } catch (err) {
    console.error("[settings/tokens] listing API keys failed", err);
    return { keys: [], error: "Could not load your API keys from Clerk. Try again in a moment." };
  }
}

export default async function TokensPage() {
  const { clerkUserId } = await requirePageUser("/settings/tokens");
  const { keys, error } = await listKeys(clerkUserId);
  const active = keys.filter((k) => !k.revoked && !k.expired);
  const inactive = keys.filter((k) => k.revoked || k.expired);

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        id="cli-h"
        title="CLI sessions"
        description="How the traces CLI stays signed in on each machine."
      >
        <div className="flex flex-col gap-3 text-body-medium text-on-surface-variant">
          <p>
            <Code>traces login</Code> signs the CLI in through Clerk&apos;s OAuth device flow. The
            short-lived access token and refresh token stay in your OS keychain; traces.host never
            stores them. Run <Code>traces logout</Code> on a machine to revoke its session.
          </p>
          <p>
            Machines that signed in through the traces.host device page use an API key named “
            {DEVICE_FLOW.apiKeyName}” instead. Revoke it below to sign that machine out.
          </p>
        </div>
      </SettingsSection>

      <SettingsSection
        id="keys-h"
        title="API keys"
        description={
          <>
            For CI and scripts: set <Code>TRACES_TOKEN</Code> for the CLI or send a bearer token to
            the REST API. Keys act as you, so treat them like passwords.
          </>
        }
      >
        <CreateApiKeyForm />
        {error ? (
          <Callout tone="danger" role="alert">
            <p>{error}</p>
          </Callout>
        ) : (
          <ApiKeyList keys={active} />
        )}
        {inactive.length ? (
          <details className="details-reset group text-body-medium">
            <summary className="state-layer -ml-3 inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-full px-3 text-label-large text-on-surface-variant">
              <ChevronRightIcon className="h-[18px] w-[18px] transition-transform group-open:rotate-90" />
              Revoked and expired ({inactive.length})
            </summary>
            <div className="mt-2">
              <ApiKeyList keys={inactive} />
            </div>
          </details>
        ) : null}
      </SettingsSection>
    </div>
  );
}

function Code({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded-xs bg-surface-container-high px-1 py-0.5 font-mono text-[0.9em] text-on-surface">
      {children}
    </code>
  );
}
