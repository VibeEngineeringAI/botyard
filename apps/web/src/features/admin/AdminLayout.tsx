import { Link, Navigate, Outlet, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Icon } from "../../ui/index.ts";
import { ModelsIcon, UsageIcon } from "../../ui/modelIcons.tsx";

const prefixed = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/**
 * Consolidated Admin hub layout wrapping /models/*, /routing, /usage, and
 * /settings with a compact top tab bar for admins.
 */
export function AdminLayout({
  children,
  fallbackTo = "/chats",
}: {
  children?: ReactNode;
  fallbackTo?: "/chats" | "/account";
}) {
  const { isAdmin } = useViewer();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  if (!isAdmin) return <Navigate to={fallbackTo} replace />;

  const onModels = prefixed(pathname, "/models") || prefixed(pathname, "/routing");
  const onUsage = prefixed(pathname, "/usage");
  const onWorkspace = prefixed(pathname, "/settings");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <nav
        aria-label="Admin"
        className="flex shrink-0 items-center gap-1 border-b border-line bg-surface px-4 shell:px-6"
      >
        <HubTab to="/models" active={onModels} icon={<ModelsIcon size={15} />}>
          Models
        </HubTab>
        <HubTab to="/usage" active={onUsage} icon={<UsageIcon size={15} />}>
          Usage
        </HubTab>
        <HubTab to="/settings" active={onWorkspace} icon={<Icon.Settings size={15} />}>
          Workspace
        </HubTab>
      </nav>
      <div className="flex min-h-0 min-w-0 flex-1">{children ?? <Outlet />}</div>
    </div>
  );
}

function HubTab({
  to,
  active,
  icon,
  children,
}: {
  to: "/models" | "/usage" | "/settings";
  active: boolean;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      aria-current={active ? "page" : undefined}
      className={cn(
        "-mb-px inline-flex h-10 items-center gap-1.5 border-b-2 px-2.5 text-[13px] font-medium hover:text-ink hover:no-underline touch-target",
        active ? "border-accent text-ink" : "border-transparent text-subtle",
      )}
    >
      {icon}
      {children}
    </Link>
  );
}
