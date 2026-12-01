import { hasAcceptedTerms, TERMS_VERSION } from "@traces-host/core-server";
import Link from "next/link";
import { AcceptTosForm, DeleteAccountForm } from "@/components/settings/account-forms";
import { SettingsSection } from "@/components/settings/section";
import { Avatar, RepBadge } from "@/components/trace/trace-card";
import { Callout } from "@/components/ui/callout";
import { CircleCheckIcon } from "@/components/ui/icons";
import { formatDate } from "@/lib/format";
import { requirePageUser } from "@/server/pages";

export default async function AccountPage() {
  // Banned users still reach this page, but only to delete their account.
  const { user, viewer } = await requirePageUser("/settings/account", { allowBanned: true });
  const banned = Boolean(user.bannedAt);
  const accepted = hasAcceptedTerms(user);
  return (
    <div className="flex flex-col gap-8">
      {banned ? (
        <Callout tone="danger" role="note" title="Your account is banned">
          <p>
            You can&apos;t upload, publish, vote or change settings. You can still delete your
            account below. Deleting it removes your data, but the ban stays attached to your GitHub
            account, so signing up again with it creates a banned account. To dispute the ban, see{" "}
            <Link href="/terms#moderation" className="underline">
              the Terms
            </Link>
            .
          </p>
        </Callout>
      ) : null}
      <SettingsSection
        id="profile-h"
        title="Profile"
        description="Your name, username and avatar come from GitHub and update when you change them there."
      >
        <div className="flex items-center gap-3.5">
          <Avatar user={user} size={44} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-2 font-medium">
              {user.displayName ?? user.username} <RepBadge reputation={user.reputation} />
            </span>
            <span className="text-sm text-fg-muted">
              <Link
                href={`/u/${encodeURIComponent(user.username)}`}
                className="hover:text-fg hover:underline"
              >
                @{user.username}
              </Link>{" "}
              · <span className="capitalize">{viewer.role}</span> · joined{" "}
              {formatDate(user.createdAt.toISOString())}
            </span>
          </div>
        </div>
      </SettingsSection>

      {banned ? null : (
        <SettingsSection
          id="tos-h"
          title="Terms"
          description="Required before you publish. Each publish also asks you to confirm the CC0 dedication."
        >
          {accepted && user.tosAcceptedAt ? (
            <p className="flex items-center gap-2 text-sm text-fg-muted">
              <CircleCheckIcon className="text-success" />
              Accepted the Terms of Service and Disclaimer on{" "}
              {formatDate(user.tosAcceptedAt.toISOString())}.
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {user.tosAcceptedAt ? (
                <p className="text-sm text-fg-muted">
                  The Terms have changed since you accepted them on{" "}
                  {formatDate(user.tosAcceptedAt.toISOString())}. Please review and accept the
                  current version to keep publishing.
                </p>
              ) : null}
              <AcceptTosForm version={TERMS_VERSION} />
            </div>
          )}
        </SettingsSection>
      )}

      <SettingsSection
        id="danger-h"
        title={<span className="text-danger-text">Delete account</span>}
        description="Deletes all your traces, collections, exports and votes, then your traces.host sign-in. This cannot be undone."
      >
        <div>
          <DeleteAccountForm username={user.username} />
        </div>
      </SettingsSection>
    </div>
  );
}
