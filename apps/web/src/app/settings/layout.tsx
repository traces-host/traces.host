import type { Metadata } from "next";
import type { ReactNode } from "react";
import { NavTabs } from "@/components/ui/tabs";

export const metadata: Metadata = { title: "Settings", robots: { index: false } };

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
      <NavTabs
        items={[
          { href: "/settings/tokens", label: "CLI & API tokens" },
          { href: "/settings/account", label: "Account" },
        ]}
      />
      {children}
    </div>
  );
}
