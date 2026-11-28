import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import type { ModelPolicy } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { ColumnHeader, EmptyState, Icon, IconButton, Pill, QueryState, SectionLabel, sideNavItem } from "../../ui/index.ts";
import { ModelsIcon, RoutingIcon } from "../../ui/modelIcons.tsx";
import { NewPolicyDialog } from "./NewPolicyDialog.tsx";
import { usePolicies, useProfiles } from "./hooks.ts";

/**
 * /models and /routing (admin only): a 280px column with Profiles, the
 * routing log and the policy list, and the selected screen beside it. On
 * phones the column is its own screen and each entry opens full screen.
 */
export function ModelsLayout({ children }: { children?: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // /models and /models/policies are the column itself on phones; everything else is a detail screen.
  const inDetail = !/^\/models\/?$/.test(pathname) && !/^\/models\/policies\/?$/.test(pathname);
  return (
    <div className="flex min-w-0 flex-1">
      <div className={cn("w-full shrink-0 border-line shell:flex shell:w-[280px] shell:border-r", inDetail ? "hidden" : "flex")}>
        <ModelsColumn pathname={pathname} />
      </div>
      <div className={cn("min-w-0 flex-1", inDetail ? "flex" : "hidden shell:flex")}>{children ?? <Outlet />}</div>
    </div>
  );
}

function ModelsColumn({ pathname }: { pathname: string }) {
  const profiles = useProfiles();
  const policies = usePolicies();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  const onProfiles = pathname === "/models" || pathname.startsWith("/models/profiles");
  const count = profiles.data?.items.length;

  return (
    <aside aria-label="Models" className="flex min-w-0 flex-1 flex-col bg-surface">
      <ColumnHeader title="Models" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <nav aria-label="Models sections" className="flex flex-col gap-0.5 p-2 max-shell:px-3">
          <Link to="/models/profiles" className={sideNavItem(onProfiles)} aria-current={onProfiles ? "page" : undefined}>
            <ModelsIcon size={16} className="text-subtle" />
            <span className="flex-1">Profiles</span>
            {count !== undefined && <span className="font-mono text-[12px] text-subtle">{count}</span>}
            <Icon.ChevronRight size={14} className="text-subtle shell:hidden" />
          </Link>
          <Link to="/models/providers" className={sideNavItem(pathname === "/models/providers")} activeProps={{ "aria-current": "page" }}>
            <Icon.Plug size={16} className="text-subtle" />
            <span className="flex-1">Providers</span>
            <Icon.ChevronRight size={14} className="text-subtle shell:hidden" />
          </Link>
          <Link to="/routing" className={sideNavItem(pathname.startsWith("/routing"))} aria-current={pathname.startsWith("/routing") ? "page" : undefined}>
            <RoutingIcon size={16} className="text-subtle" />
            <span className="flex-1">Routing log</span>
            <Icon.ChevronRight size={14} className="text-subtle shell:hidden" />
          </Link>
        </nav>
        <div className="flex items-center justify-between gap-2 px-4 pb-1 pt-3">
          <SectionLabel as="h3">Policies</SectionLabel>
          <IconButton label="New policy" size="sm" variant="ghost" onClick={() => setCreating(true)} className="max-shell:size-11">
            <Icon.Plus size={14} />
          </IconButton>
        </div>
        <QueryState
          query={policies}
          isEmpty={(d) => d.items.length === 0}
          empty={
            <EmptyState title="No policies yet" className="py-6">
              A policy says which models each task may use.
            </EmptyState>
          }
        >
          {(d) => <PolicyList policies={d.items} pathname={pathname} />}
        </QueryState>
      </div>
      <NewPolicyDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(p) => {
          setCreating(false);
          void navigate({ to: "/models/policies/$policyId", params: { policyId: p.id } });
        }}
      />
    </aside>
  );
}

function PolicyList({ policies, pathname }: { policies: ModelPolicy[]; pathname: string }) {
  const sorted = [...policies].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  return (
    <ul aria-label="Policies" className="m-0 flex list-none flex-col gap-0.5 p-2 pt-0 max-shell:px-3">
      {sorted.map((p) => {
        const active = pathname === `/models/policies/${p.id}`;
        return (
          <li key={p.id}>
            <Link
              to="/models/policies/$policyId"
              params={{ policyId: p.id }}
              aria-current={active ? "page" : undefined}
              className={cn(sideNavItem(active), "items-start py-2")}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-center gap-2">
                  <span className="truncate font-medium">{p.name}</span>
                  {p.isDefault && <Pill tone="accent">Default</Pill>}
                </span>
                {p.description && <span className="line-clamp-2 text-[12px] text-subtle">{p.description}</span>}
              </span>
              <Icon.ChevronRight size={14} className="mt-1 text-subtle shell:hidden" />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Shown beside the column on desktop at /models/policies. */
export function PoliciesIndex() {
  return (
    <main className="flex flex-1 items-center justify-center bg-ground">
      <EmptyState icon={<ModelsIcon />} title="Pick a policy">
        A policy lists which model profiles each task may use, per complexity tier, and how conversations are compacted.
      </EmptyState>
    </main>
  );
}

/** Back to the column, in detail headers on phones only. */
export function BackToModels() {
  return (
    <Link to="/models" aria-label="Models" className="-ml-2 flex size-11 items-center justify-center rounded-control text-subtle hover:bg-sunken shell:hidden">
      <Icon.Back size={18} />
    </Link>
  );
}
