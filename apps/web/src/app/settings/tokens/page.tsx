import { clerkClient } from "@clerk/nextjs/server";
import { DEVICE_FLOW } from "@traces-host/core-server";
import { ApiKeyList, type ApiKeyRow, CreateApiKeyForm } from "@/components/settings/api-keys";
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
      <section aria-labelledby="cli-h" className="flex flex-col gap-2">
        <h2 id="cli-h" className="text-lg font-semibold">
          CLI sessions
        </h2>
        <p className="text-sm text-fg-muted">
          <code className="font-mono">traces login</code> signs the CLI in through Clerk&apos;s
          OAuth device flow. The CLI keeps a short-lived access token and a refresh token in your OS
          keychain; traces.host never stores them. Run{" "}
          <code className="font-mono">traces logout</code> on a machine to revoke its session. If
          the CLI logged in through the traces.host device page instead, that machine uses an API
          key named “{DEVICE_FLOW.apiKeyName}” listed below — revoke it to sign that machine out.
        </p>
      </section>

      <section aria-labelledby="keys-h" className="flex flex-col gap-3">
        <h2 id="keys-h" className="text-lg font-semibold">
          API keys
        </h2>
        <p className="text-sm text-fg-muted">
          For CI and scripts: set <code className="font-mono">TRACES_TOKEN</code> for the CLI or
          send <code className="font-mono">Authorization: Bearer &lt;key&gt;</code> to the REST API.
          Keys act as you, so treat them like passwords.
        </p>
        <CreateApiKeyForm />
        {error ? (
          <p role="alert" className="text-sm text-danger-text">
            {error}
          </p>
        ) : (
          <ApiKeyList keys={active} />
        )}
        {inactive.length ? (
          <details className="text-sm">
            <summary className="cursor-pointer text-fg-muted">
              Revoked and expired ({inactive.length})
            </summary>
            <div className="mt-2">
              <ApiKeyList keys={inactive} />
            </div>
          </details>
        ) : null}
      </section>
    </div>
  );
}
