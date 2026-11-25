import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useWorkspaceEvents } from "../lib/events.ts";
import { cn } from "../lib/cn.ts";
import { Icon } from "../ui/index.ts";
import { moreSections, sections, settingsSection } from "./nav.ts";

/**
 * Desktop (≥900px): 64px icon rail + the page. The page decides its own
 * columns (list 280px, main, right panel 320px).
 * Phone: the page fills the screen and a bottom tab bar replaces the rail. The
 * tab bar hides inside a chat thread so the composer gets the space.
 */
export function Shell() {
  useWorkspaceEvents();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const inThread = /^\/chats\/[^/]+/.test(pathname);
  return (
    <div className="flex h-dvh w-full overflow-hidden bg-ground text-ink">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-control focus:bg-surface focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <Rail />
      <div className="flex min-w-0 flex-1 flex-col">
        <div id="main" className="flex min-h-0 flex-1">
          <Outlet />
        </div>
        {!inThread && <TabBar pathname={pathname} />}
      </div>
    </div>
  );
}

function Rail() {
  return (
    <nav aria-label="Primary" className="hidden w-16 shrink-0 flex-col items-center gap-1 border-r border-line bg-surface px-2.5 py-3 shell:flex">
      <div
        aria-label="Botyard"
        role="img"
        className="mb-2 flex size-9 shrink-0 items-center justify-center rounded-control bg-ink font-display text-[15px] font-semibold text-surface"
      >
        B
      </div>
      {sections.map((s) => (
        <RailLink key={s.to} to={s.to} label={s.label} icon={<s.icon />} />
      ))}
      <div className="flex-1" />
      <RailLink to={settingsSection.to} label={settingsSection.label} icon={<settingsSection.icon />} />
    </nav>
  );
}

function RailLink({ to, label, icon }: { to: string; label: string; icon: React.ReactNode }) {
  return (
    <Link
      to={to}
      aria-label={label}
      title={label}
      className="flex size-11 items-center justify-center rounded-control text-subtle hover:bg-sunken hover:text-ink hover:no-underline"
      activeProps={{ className: "bg-sunken !text-ink", "aria-current": "page" }}
    >
      {icon}
    </Link>
  );
}

function TabBar({ pathname }: { pathname: string }) {
  const moreActive = moreSections.some((s) => pathname.startsWith(s.to)) || pathname.startsWith("/more");
  return (
    <nav aria-label="Primary" className="flex shrink-0 border-t border-line bg-surface px-2 pb-[max(8px,env(safe-area-inset-bottom))] pt-1 shell:hidden">
      {sections
        .filter((s) => s.tab)
        .map((s) => (
          <TabLink key={s.to} to={s.to} label={s.label} icon={<s.icon />} />
        ))}
      <TabLink to="/more" label="More" icon={<Icon.More />} forceActive={moreActive} />
    </nav>
  );
}

function TabLink({ to, label, icon, forceActive }: { to: string; label: string; icon: React.ReactNode; forceActive?: boolean }) {
  return (
    <Link
      to={to}
      className={cn(
        "flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11.5px] font-medium text-subtle hover:no-underline",
        forceActive && "!text-accent",
      )}
      activeProps={{ className: "!text-accent", "aria-current": "page" }}
    >
      {icon}
      {label}
    </Link>
  );
}
