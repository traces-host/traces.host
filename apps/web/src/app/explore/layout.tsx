import type { ReactNode } from "react";
import { NavTabs } from "@/components/ui/tabs";

/** Explore shell: title and the Traces | Collections tabs. */
export default function ExploreLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-4">
        <h1 id="explore-title" className="text-2xl font-semibold tracking-tight">
          Explore
        </h1>
        <NavTabs
          items={[
            { href: "/explore", label: "Traces", exact: true },
            { href: "/explore/collections", label: "Collections" },
          ]}
        />
      </div>
      {children}
    </div>
  );
}
