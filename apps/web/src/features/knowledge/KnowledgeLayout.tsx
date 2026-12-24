import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { Icon } from "../../ui/index.ts";
import { LibraryIcon } from "../../ui/libraryIcons.tsx";

const prefixed = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/**
 * Unified Knowledge workspace layout wrapping /library and /memory with a slim
 * top tab bar so files and memory read as one section without modifying either page.
 */
export function KnowledgeLayout({ children }: { children?: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const onLibrary = prefixed(pathname, "/library");
  const onMemory = prefixed(pathname, "/memory");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <nav
        aria-label="Knowledge"
        className="flex shrink-0 items-center gap-1 border-b border-line bg-surface px-4 shell:px-6"
      >
        <HubTab to="/library" active={onLibrary} icon={<LibraryIcon size={15} />}>
          Files (Library)
        </HubTab>
        <HubTab to="/memory" active={onMemory} icon={<Icon.Brain size={15} />}>
          Memory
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
  to: "/library" | "/memory";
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
