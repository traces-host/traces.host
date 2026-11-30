import { normalizeUserCode } from "@traces-host/core-server";
import type { Metadata } from "next";
import { DeviceDecision } from "@/components/device-decision";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { cardClasses } from "@/components/ui/card";
import { TerminalIcon } from "@/components/ui/icons";
import { Input, Label } from "@/components/ui/input";
import { formatRelative } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Sign in the CLI", robots: { index: false } };

type Props = { searchParams: Promise<{ code?: string | string[] }> };

function CodeForm({ defaultValue, error }: { defaultValue?: string; error?: string }) {
  return (
    <form method="get" action="/cli/device" className="flex flex-col gap-2">
      <Label htmlFor="code">Code shown in your terminal</Label>
      <div className="flex gap-2">
        <Input
          id="code"
          name="code"
          required
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          placeholder="XXXX-XXXX"
          defaultValue={defaultValue}
          className="h-12 font-mono text-title-medium tracking-[0.2em] uppercase"
          maxLength={12}
          aria-invalid={error ? true : undefined}
        />
        <Button type="submit" size="lg">
          Continue
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-body-medium text-error">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export default async function DeviceLoginPage({ searchParams }: Props) {
  const sp = await searchParams;
  const rawCode = typeof sp.code === "string" ? sp.code : "";
  const { user, viewer } = await requirePageUser(
    rawCode ? `/cli/device?code=${encodeURIComponent(rawCode)}` : "/cli/device",
  );
  const code = normalizeUserCode(rawCode);

  let body: React.ReactNode;
  if (!rawCode) {
    body = <CodeForm />;
  } else if (!code) {
    body = (
      <CodeForm
        defaultValue={rawCode}
        error="That doesn't look like a valid code (format: XXXX-XXXX)."
      />
    );
  } else {
    const services = await getServices();
    const request = await services.device.lookup(code, viewer);
    if (!request) {
      body = (
        <CodeForm
          defaultValue={code}
          error="Unknown code. Check your terminal, or run `traces login` again."
        />
      );
    } else if (request.expired) {
      body = <CodeForm error="This code has expired. Run `traces login` again for a new one." />;
    } else if (request.status !== "pending") {
      body = (
        <Callout tone="neutral">
          <p>
            This request was already{" "}
            {request.status === "consumed" ? "approved and used" : request.status}. If that
            wasn&apos;t you, revoke the “traces CLI” key in{" "}
            <a href="/settings/tokens" className="font-medium text-on-surface underline">
              settings
            </a>
            .
          </p>
        </Callout>
      );
    } else {
      body = (
        <div className="flex flex-col gap-5">
          <dl
            className={cardClasses({
              className: "grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 p-4 text-body-medium",
            })}
          >
            <dt className="text-on-surface-variant">Code</dt>
            <dd className="font-mono font-semibold tracking-widest">{request.userCode}</dd>
            <dt className="text-on-surface-variant">Client</dt>
            <dd className="font-mono break-all">{request.clientInfo.client ?? "unknown"}</dd>
            {request.clientInfo.userAgent ? (
              <>
                <dt className="text-on-surface-variant">User agent</dt>
                <dd className="font-mono text-body-small break-all">
                  {request.clientInfo.userAgent}
                </dd>
              </>
            ) : null}
            <dt className="text-on-surface-variant">Requested</dt>
            <dd>{formatRelative(request.createdAt.toISOString())}</dd>
            <dt className="text-on-surface-variant">Signing in as</dt>
            <dd>@{user.username}</dd>
          </dl>
          <Callout tone="warn">
            <p>
              Only approve if you just ran <code className="font-mono">traces login</code> and the
              code matches your terminal. Approving creates an API key named “traces CLI” that can
              upload and publish as you.
            </p>
          </Callout>
          <DeviceDecision userCode={request.userCode} />
        </div>
      );
    }
  }

  return (
    <div className="mx-auto flex max-w-md flex-col gap-8 py-4">
      <header className="flex flex-col gap-3">
        <span className="flex h-12 w-12 items-center justify-center rounded-md bg-secondary-container text-on-secondary-container">
          <TerminalIcon className="h-6 w-6" />
        </span>
        <h1 className="text-headline-medium">Sign in the traces CLI</h1>
        <p className="text-on-surface-variant">
          Confirm the code from your terminal to connect the CLI to your traces.host account.
        </p>
      </header>
      {body}
    </div>
  );
}
