"use client";

import { useClerk } from "@clerk/nextjs";
import { DropdownMenu, type MenuItem } from "@/components/ui/dropdown-menu";

export function UserMenu({
  username,
  avatarUrl,
  isAdmin,
}: {
  username: string;
  avatarUrl: string | null;
  isAdmin: boolean;
}) {
  const { signOut } = useClerk();
  const items: MenuItem[] = [
    { type: "label", label: `@${username}` },
    { label: "Your profile", href: `/u/${encodeURIComponent(username)}` },
    { label: "Drafts", href: "/drafts" },
    { label: "Dashboard", href: "/dashboard/traces" },
    { label: "Exports", href: "/dashboard/exports" },
    { type: "separator" },
    { label: "API tokens", href: "/settings/tokens" },
    { label: "Account", href: "/settings/account" },
    ...(isAdmin ? ([{ label: "Admin", href: "/admin" }] satisfies MenuItem[]) : []),
    { type: "separator" },
    { label: "Sign out", onSelect: () => void signOut({ redirectUrl: "/" }) },
  ];
  return (
    <DropdownMenu
      label="Account menu"
      items={items}
      triggerClassName="state-layer inline-flex h-10 w-10 items-center justify-center rounded-full"
      trigger={
        avatarUrl ? (
          // biome-ignore lint/performance/noImgElement: small avatar
          <img
            src={avatarUrl}
            alt=""
            width={32}
            height={32}
            referrerPolicy="no-referrer"
            className="h-8 w-8 rounded-full bg-surface-container-highest"
          />
        ) : (
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-primary-container text-label-medium text-on-primary-container uppercase">
            {username.slice(0, 2)}
          </span>
        )
      }
    />
  );
}
