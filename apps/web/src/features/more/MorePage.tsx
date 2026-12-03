import { Link } from "@tanstack/react-router";
import { accountSection, moreGroups, visibleNav } from "../../app/nav.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Icon, PageHeader, Pill, SectionLabel } from "../../ui/index.ts";
import { PersonAvatar } from "../account/PersonAvatar.tsx";
import { usePendingApprovals } from "../approvals/hooks.ts";

/** Phone-only index of the sections that don't fit in the tab bar. */
export function MorePage() {
  const { isAdmin, user } = useViewer();
  const approvals = usePendingApprovals();
  const approvalCount = approvals.data?.items.length ?? 0;

  const groups = moreGroups
    .filter((group) => isAdmin || group.adminOnly !== true)
    .map((group) => ({ ...group, items: visibleNav(group.items, isAdmin) }))
    .filter((group) => group.items.length > 0);

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-surface">
      <PageHeader title="More" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Link
          to={accountSection.to}
          aria-label={`Account: ${user.name}`}
          className="flex min-h-[72px] items-center gap-3 border-b border-line px-4 py-3 text-ink hover:bg-sunken hover:no-underline"
        >
          <PersonAvatar user={user} own size="lg" />
          <span className="flex min-w-0 flex-1 flex-col">
            <strong className="truncate text-[15px] font-semibold">{user.name}</strong>
            <span className="truncate text-[13px] text-subtle">{user.email}</span>
          </span>
          <Pill tone={isAdmin ? "accent" : "neutral"}>{isAdmin ? "Admin" : "Member"}</Pill>
          <Icon.ChevronRight size={16} className="text-subtle" />
        </Link>
        {groups.map((group) => (
          <section key={group.id} aria-label={group.label ?? "Workspace"}>
            {group.label && (
              <div className="border-b border-line bg-ground px-4 py-2">
                <SectionLabel as="h2">{group.label}</SectionLabel>
              </div>
            )}
            <ul className="m-0 list-none p-0">
              {group.items.map((s) => {
                const pendingApprovals = s.to === "/approvals" ? approvalCount : 0;
                return (
                  <li key={s.to}>
                    <Link
                      to={s.to}
                      aria-label={pendingApprovals > 0 ? `${s.label}, ${pendingApprovals} pending` : undefined}
                      className="flex min-h-14 items-center gap-3 border-b border-line px-4 text-ink hover:bg-sunken hover:no-underline"
                    >
                      <span className="text-subtle">
                        <s.icon />
                      </span>
                      <span className="flex-1 text-[15px] font-medium">{s.label}</span>
                      {pendingApprovals > 0 && (
                        <Pill tone="accent" mono aria-hidden="true">
                          {pendingApprovals}
                        </Pill>
                      )}
                      <Icon.ChevronRight size={16} className="text-subtle" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </main>
  );
}
