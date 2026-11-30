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
      triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-full ring-1 ring-border transition-shadow hover:ring-border-strong"
      trigger={
        avatarUrl ? (
          // biome-ignore lint/performance/noImgElement: small avatar
          <img
            src={avatarUrl}
            alt=""
            width={28}
            height={28}
            referrerPolicy="no-referrer"
            className="h-7 w-7 rounded-full bg-bg-inset"
          />
        ) : (
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-bg-inset text-[11px] font-semibold text-fg-muted uppercase">
            {username.slice(0, 2)}
          </span>
        )
      }
    />
  );
}
