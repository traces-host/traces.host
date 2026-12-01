import type { Metadata } from "next";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/page-header";
import { NavTabs } from "@/components/ui/tabs";
import { formatInt } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Admin", robots: { index: false } };

/** Count next to a tab label; highlighted when something is waiting on an admin. */
function TabCount({ n, label }: { n: number; label: string }) {
  if (n <= 0) return null;
  return (
    <span
      title={`${formatInt(n)} ${label}`}
      className="ml-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-warn-subtle px-1.5 text-[11px] font-medium text-warn-text tabular-nums"
    >
      {formatInt(n)}
      <span className="sr-only"> {label}</span>
    </span>
  );
}

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const { viewer } = await requirePageUser("/admin", { admin: true });
  const services = await getServices();
  const [counts, openCreditFlags] = await Promise.all([
    services.moderation.overview(viewer),
    services.creditAdmin.openFlagCount(viewer),
  ]);
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <PageHeader
        title="Admin"
        description="Moderate reports, quarantined traces and users. Every action is written to the audit log."
      />
      <NavTabs
        items={[
          {
            href: "/admin/reports",
            label: (
              <>
                Reports
                <TabCount n={counts.pendingReports} label="pending" />
              </>
            ),
          },
          {
            href: "/admin/quarantine",
            label: (
              <>
                Quarantine
                <TabCount n={counts.quarantinedTraces} label="quarantined" />
              </>
            ),
          },
          { href: "/admin/users", label: "Users" },
          { href: "/admin/collections", label: "Collections" },
          {
            href: "/admin/inference",
            label: (
              <>
                Inference
                <TabCount n={openCreditFlags} label="open credit flags" />
              </>
            ),
          },
          { href: "/admin/audit", label: "Audit log" },
          { href: "/admin/system", label: "System" },
        ]}
      />
      {children}
    </div>
  );
}
