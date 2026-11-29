import Link from "next/link";
import { AcceptTosForm, DeleteAccountForm } from "@/components/settings/account-forms";
import { Avatar, RepBadge } from "@/components/trace/trace-card";
import { formatDate } from "@/lib/format";
import { requirePageUser } from "@/server/pages";

export default async function AccountPage() {
  const { user, viewer } = await requirePageUser("/settings/account");
  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="profile-h" className="flex flex-col gap-3">
        <h2 id="profile-h" className="text-lg font-semibold">
          Profile
        </h2>
        <div className="flex items-center gap-3">
          <Avatar user={user} size={48} />
          <div className="flex flex-col">
            <span className="font-medium">
              {user.displayName ?? user.username} <RepBadge reputation={user.reputation} />
            </span>
            <span className="text-sm text-fg-muted">
              <Link href={`/u/${encodeURIComponent(user.username)}`} className="hover:underline">
                @{user.username}
              </Link>{" "}
              · {viewer.role} · joined {formatDate(user.createdAt.toISOString())}
            </span>
          </div>
        </div>
        <p className="text-sm text-fg-muted">
          Your name, username and avatar come from GitHub through Clerk and update when you change
          them there.
        </p>
      </section>

      <section aria-labelledby="tos-h" className="flex flex-col gap-3">
        <h2 id="tos-h" className="text-lg font-semibold">
          Terms
        </h2>
        {user.tosAcceptedAt ? (
          <p className="text-sm text-fg-muted">
            You accepted the Terms, Privacy notice and Disclaimer on{" "}
            {formatDate(user.tosAcceptedAt.toISOString())}. Each publish also asks you to confirm
            the CC0 dedication.
          </p>
        ) : (
          <AcceptTosForm />
        )}
      </section>

      <section
        aria-labelledby="danger-h"
        className="flex flex-col gap-3 rounded-xl border border-danger/40 p-4"
      >
        <h2 id="danger-h" className="text-lg font-semibold text-danger-text">
          Delete account
        </h2>
        <p className="text-sm text-fg-muted">
          Deletes all your traces, collections, exports and votes, then your traces.host sign-in.
          This cannot be undone.
        </p>
        <div>
          <DeleteAccountForm username={user.username} />
        </div>
      </section>
    </div>
  );
}
