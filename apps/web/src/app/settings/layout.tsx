import type { Metadata } from "next";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/page-header";
import { NavTabs } from "@/components/ui/tabs";

export const metadata: Metadata = { title: "Settings", robots: { index: false } };

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <PageHeader title="Settings" />
      <NavTabs
        items={[
          { href: "/settings/tokens", label: "CLI & API tokens" },
          { href: "/settings/usage", label: "Usage" },
          { href: "/settings/account", label: "Account" },
        ]}
      />
      <div className="pt-4">{children}</div>
    </div>
  );
}
