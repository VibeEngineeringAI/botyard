import { Link, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { restartEventStream, useEventStreamStatus, useWorkspaceEvents } from "../lib/events.ts";
import { useConversations } from "../features/chat/hooks.ts";
import { usePendingApprovals } from "../features/approvals/hooks.ts";
import { cn } from "../lib/cn.ts";
import { capacitorApp, onAppWake, trackVisualViewport, useHardwareBack } from "../lib/native.ts";
import { Icon, SkipLink, StatusDot } from "../ui/index.ts";
import { useViewer } from "../lib/viewer.tsx";
import { PersonAvatar } from "../features/account/PersonAvatar.tsx";
import { accountSection, railSectionFor, sections, settingsSection, tabSectionFor, visibleNav } from "./nav.ts";

/**
 * Desktop (≥900px): 64px icon rail + the page. The page decides its own
 * columns (list 280px, main, right panel 320px).
 * Phone: the page fills the screen and a bottom tab bar replaces the rail. The
 * tab bar hides inside a chat thread so the composer gets the space.
 *
 * The shell is sized to the visual viewport (`--app-height`, so the composer
 * stays above the on-screen keyboard) and pads the safe-area insets of
 * edge-to-edge WebViews and installed web apps.
 */
export function Shell() {
  useWorkspaceEvents();
  useNativeIntegration();
  const inbox = useConversations();
  const approvals = usePendingApprovals();
  const inboxRows = inbox.data?.firstPage.filter((row) => row.unread > 0 || row.awaitingApproval) ?? [];
  const chatAttention = inboxRows.length;
  const approvalItems = approvals.data?.items ?? [];
  const approvalCount = approvalItems.length;
  // Deduplicate pending approvals against inbox rows so document.title doesn't double-count interactive approvals.
  const seen = new Set(inboxRows.map((r) => r.id));
  const extraBackgroundApprovals = approvalItems.filter((item) => !seen.has(item.conversationId)).length;
  const totalAttention = chatAttention + extraBackgroundApprovals;
  useEffect(() => {
    document.title = totalAttention ? `(${totalAttention}) Botyard` : "Botyard";
    return () => { document.title = "Botyard"; };
  }, [totalAttention]);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // A bot's details and the new-chat form are pages with the tab bar; only a thread hides it.
  const inThread = /^\/chats\/(?!new$|bots\/)[^/]+/.test(pathname);
  return (
    <div className="flex h-[var(--app-height,100dvh)] w-full overflow-hidden bg-ground pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] text-ink">
      <SkipLink targetId="main" />
      <Rail attention={chatAttention} approvals={approvalCount} active={railSectionFor(pathname)} />
      <div className="flex min-w-0 flex-1 flex-col">
        <ConnectionBanner />
        <div id="main" tabIndex={-1} className="flex min-h-0 flex-1">
          <Outlet />
        </div>
        {!inThread && <TabBar attention={chatAttention} approvals={approvalCount} active={tabSectionFor(pathname)} />}
      </div>
    </div>
  );
}

function ConnectionBanner() {
  const streamStatus = useEventStreamStatus();
  const [wasDisconnected, setWasDisconnected] = useState(false);

  useEffect(() => {
    if (streamStatus === "offline") setWasDisconnected(true);
    else if (streamStatus === "open") setWasDisconnected(false);
  }, [streamStatus]);

  if (streamStatus === "open" || (streamStatus === "connecting" && !wasDisconnected)) return null;

  const offline = streamStatus === "offline";
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center justify-center gap-2 border-b border-line bg-sunken px-3 py-1 text-[12px] text-subtle"
    >
      <StatusDot className={offline ? "text-danger" : "text-busy"} />
      <span>{offline ? "Live updates paused — reconnecting…" : "Reconnecting to live updates…"}</span>
      {offline && (
        <button
          type="button"
          onClick={() => restartEventStream(true)}
          className="cursor-pointer rounded-control px-1.5 py-0.5 font-medium text-ink underline-offset-2 hover:bg-surface hover:underline"
        >
          Reconnect
        </button>
      )}
    </div>
  );
}

function useNativeIntegration() {
  const router = useRouter();
  useHardwareBack(router.history);
  useEffect(() => trackVisualViewport(), []);
  // A stream the OS suspended in the background can look open while delivering nothing.
  useEffect(() => onAppWake(() => restartEventStream(Boolean(capacitorApp()))), []);
}

function Rail({ active, attention, approvals }: { active: string | null; attention: number; approvals: number }) {
  const { isAdmin, user } = useViewer();
  return (
    <nav aria-label="Primary" className="hidden w-16 shrink-0 flex-col items-center gap-1 border-r border-line bg-surface px-2.5 py-3 shell:flex">
      <div
        aria-label="Botyard"
        role="img"
        className="mb-2 flex size-9 shrink-0 items-center justify-center rounded-control bg-ink font-display text-[15px] font-semibold text-surface"
      >
        B
      </div>
      {visibleNav(sections, isAdmin).map((s) => {
        const badge = s.to === "/chats" ? attention : s.to === "/approvals" ? approvals : 0;
        const aria =
          s.to === "/chats" && attention
            ? `Chats, ${attention} needing attention`
            : s.to === "/approvals" && approvals
              ? `Approvals, ${approvals} pending`
              : s.label;
        return (
          <RailLink
            key={s.to}
            to={s.to}
            label={aria}
            icon={<span className="relative"><s.icon />{badge > 0 && <AttentionCount count={badge} />}</span>}
            active={active === s.to}
          />
        );
      })}
      <div className="flex-1" />
      <RailLink to={settingsSection.to} label={settingsSection.label} icon={<settingsSection.icon />} active={active === settingsSection.to} />
      <RailLink
        to={accountSection.to}
        label={`${accountSection.label}: ${user.name}`}
        icon={<PersonAvatar user={user} own size="sm" />}
        active={active === accountSection.to}
      />
    </nav>
  );
}

function RailLink({ to, label, icon, active }: { to: string; label: string; icon: React.ReactNode; active: boolean }) {
  return (
    <Link
      to={to}
      aria-label={label}
      title={label}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex size-11 items-center justify-center rounded-control text-subtle hover:bg-sunken hover:text-ink hover:no-underline",
        active && "bg-sunken text-ink",
      )}
    >
      {icon}
    </Link>
  );
}

function TabBar({ active, attention, approvals }: { active: string | null; attention: number; approvals: number }) {
  const { isAdmin } = useViewer();
  return (
    <nav aria-label="Primary" className="flex shrink-0 border-t border-line bg-surface px-2 pb-[max(8px,env(safe-area-inset-bottom))] pt-1 shell:hidden">
      {visibleNav(sections, isAdmin)
        .filter((s) => s.tab)
        .map((s) => {
          const ariaLabel = s.to === "/chats" && attention > 0 ? `Chats, ${attention} needing attention` : s.label;
          return (
            <TabLink
              key={s.to}
              to={s.to}
              label={s.label}
              ariaLabel={ariaLabel}
              icon={<span className="relative"><s.icon />{s.to === "/chats" && <AttentionCount count={attention} />}</span>}
              active={active === s.to}
            />
          );
        })}
      <TabLink
        to="/more"
        label="More"
        ariaLabel={approvals > 0 ? `More, ${approvals} pending ${approvals === 1 ? "approval" : "approvals"}` : "More"}
        icon={<span className="relative"><Icon.More />{approvals > 0 && <AttentionCount count={approvals} />}</span>}
        active={active === "/more"}
      />
    </nav>
  );
}

function TabLink({ to, label, ariaLabel, icon, active }: { to: string; label: string; ariaLabel?: string; icon: React.ReactNode; active: boolean }) {
  return (
    <Link
      to={to}
      aria-label={ariaLabel ?? label}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11.5px] font-medium text-subtle hover:no-underline",
        active && "text-accent",
      )}
    >
      {icon}
      {label}
    </Link>
  );
}

function AttentionCount({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span
      aria-hidden="true"
      className="absolute -right-2.5 -top-1.5 min-w-4 rounded-full bg-accent px-1 text-center font-mono text-[10px] leading-4 text-on-accent"
    >
      {count}
    </span>
  );
}
