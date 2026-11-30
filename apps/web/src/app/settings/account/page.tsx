import Link from "next/link";
import { AcceptTosForm, DeleteAccountForm } from "@/components/settings/account-forms";
import { SettingsSection } from "@/components/settings/section";
import { Avatar, RepBadge } from "@/components/trace/trace-card";
import { CircleCheckIcon } from "@/components/ui/icons";
import { formatDate } from "@/lib/format";
import { requirePageUser } from "@/server/pages";

export default async function AccountPage() {
  const { user, viewer } = await requirePageUser("/settings/account");
  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        id="profile-h"
        title="Profile"
        description="Your name, username and avatar come from GitHub and update when you change them there."
      >
        <div className="flex items-center gap-3.5">
          <Avatar user={user} size={44} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-2 text-title-medium">
              {user.displayName ?? user.username} <RepBadge reputation={user.reputation} />
            </span>
            <span className="text-body-medium text-on-surface-variant">
              <Link
                href={`/u/${encodeURIComponent(user.username)}`}
                className="hover:text-on-surface hover:underline"
              >
                @{user.username}
              </Link>{" "}
              · <span className="capitalize">{viewer.role}</span> · joined{" "}
              {formatDate(user.createdAt.toISOString())}
            </span>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        id="tos-h"
        title="Terms"
        description="Required before you publish. Each publish also asks you to confirm the CC0 dedication."
      >
        {user.tosAcceptedAt ? (
          <p className="flex items-center gap-2 text-body-medium text-on-surface-variant">
            <CircleCheckIcon className="text-success" />
            Accepted the Terms, Privacy notice and Disclaimer on{" "}
            {formatDate(user.tosAcceptedAt.toISOString())}.
          </p>
        ) : (
          <AcceptTosForm />
        )}
      </SettingsSection>

      <SettingsSection
        id="danger-h"
        title={<span className="text-error">Delete account</span>}
        description="Deletes all your traces, collections, exports and votes, then your traces.host sign-in. This cannot be undone."
      >
        <div>
          <DeleteAccountForm username={user.username} />
        </div>
      </SettingsSection>
    </div>
  );
}
