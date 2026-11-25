import type { ReactNode } from "react";
import { EmptyState, PageHeader } from "../ui/index.ts";

/**
 * Stand-in for a section that hasn't been built yet. Replace the feature's
 * page component; the route in src/app/router.tsx stays the same.
 */
export function PlaceholderPage({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader title={title} />
      <div className="flex flex-1 items-center justify-center overflow-y-auto">
        <EmptyState icon={icon} title={`${title} is coming soon`}>
          {children}
        </EmptyState>
      </div>
    </main>
  );
}
