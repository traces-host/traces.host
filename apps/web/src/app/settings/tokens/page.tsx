import { clerkClient } from "@clerk/nextjs/server";
import { DEVICE_FLOW } from "@traces-host/core-server";
import { ApiKeyList, type ApiKeyRow, CreateApiKeyForm } from "@/components/settings/api-keys";
import { SettingsSection } from "@/components/settings/section";
import { Callout } from "@/components/ui/callout";
import { ChevronRightIcon } from "@/components/ui/icons";
import { reportError } from "@/server/error-sink";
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
    reportError(err, { label: "[settings/tokens] listing API keys failed" });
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
        <div className="flex flex-col gap-3 text-sm leading-relaxed text-fg-muted">
          <p>
            <Code>traces login</Code> signs the CLI in through Clerk&apos;s OAuth device flow. The
            short-lived access token and refresh token stay in your OS keychain; traces.host never
            stores them. Run <Code>traces logout</Code> on a machine to revoke its session.
          </p>
          <p>
            Machines that signed in through the traces.host device page use an API key named “
            {DEVICE_FLOW.apiKeyName} (CODE)” instead, where CODE is the code you approved. Revoke it
            below to sign that machine out.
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
          <details className="details-reset group text-sm">
            <summary className="inline-flex cursor-pointer items-center gap-1 text-fg-muted hover:text-fg">
              <ChevronRightIcon className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
              Revoked and expired ({inactive.length})
            </summary>
            <div className="mt-3">
              <ApiKeyList keys={inactive} />
            </div>
          </details>
        ) : null}
      </SettingsSection>
    </div>
  );
}

function Code({ children }: { children: React.ReactNode }) {
  return <code className="font-mono text-[13px] text-fg">{children}</code>;
}
