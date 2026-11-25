import { Link } from "@tanstack/react-router";
import { moreSections, visibleNav } from "../../app/nav.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Icon, PageHeader } from "../../ui/index.ts";

/** Phone-only index of the sections that don't fit in the tab bar. */
export function MorePage() {
  const { isAdmin } = useViewer();
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-surface">
      <PageHeader title="More" />
      <ul className="m-0 list-none p-0">
        {visibleNav(moreSections, isAdmin).map((s) => (
          <li key={s.to}>
            <Link to={s.to} className="flex min-h-14 items-center gap-3 border-b border-line px-4 text-ink hover:bg-sunken hover:no-underline">
              <span className="text-subtle">
                <s.icon />
              </span>
              <span className="flex-1 text-[15px] font-medium">{s.label}</span>
              <Icon.ChevronRight size={16} className="text-subtle" />
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
