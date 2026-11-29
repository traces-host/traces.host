import type { Metadata } from "next";
import type { ReactNode } from "react";
import { NavTabs } from "@/components/ui/tabs";

export const metadata: Metadata = { title: "Dashboard", robots: { index: false } };

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
      <NavTabs
        items={[
          { href: "/dashboard/traces", label: "Traces" },
          { href: "/dashboard/collections", label: "Collections" },
          { href: "/dashboard/exports", label: "Exports" },
        ]}
      />
      {children}
    </div>
  );
}
