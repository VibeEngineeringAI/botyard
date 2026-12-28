import { Link, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";
import { restartEventStream, useEventStreamStatus, useWorkspaceEvents } from "../lib/events.ts";
import { useConversations } from "../features/chat/hooks.ts";
import { usePendingApprovals } from "../features/approvals/hooks.ts";
import { cn } from "../lib/cn.ts";
import { topModal } from "../lib/modals.ts";
import { capacitorApp, onAppWake, trackVisualViewport, useHardwareBack } from "../lib/native.ts";
import { Icon, SkipLink, StatusDot, useToast } from "../ui/index.ts";
import { useViewer } from "../lib/viewer.tsx";
import { OutageBanner } from "../features/models/OutageBanner.tsx";
import { PersonAvatar } from "../features/account/PersonAvatar.tsx";
import type { CommandPalette as CommandPaletteComponent } from "./CommandPalette.tsx";
import { accountSection, adminSection, railSectionFor, sections, tabSectionFor, visibleNav } from "./nav.ts";

/**
 * Desktop (≥900px): 88px icon-and-label rail + the page. The page decides its
 * own columns (list 280px, main, right panel 320px).
 * Phone: the page fills the screen and a bottom tab bar replaces the rail. The
 * tab bar hides inside a chat thread so the composer gets the space.
 *
 * The shell is sized to the visual viewport (`--app-height`, so the composer
 * stays above the on-screen keyboard) and pads the safe-area insets of
 * edge-to-edge WebViews and installed web apps.
 */
type Palette = typeof CommandPaletteComponent;
let loadedPalette: Palette | undefined;
let loadingPalette: Promise<Palette> | undefined;

/**
 * The command palette's code is fetched the first time it is wanted (or on hover or focus of the search
 * button), not with the shell. A failed fetch is forgotten so the next attempt tries again.
 */
function loadCommandPalette(): Promise<Palette> {
  loadingPalette ??= import("./CommandPalette.tsx").then(
    (mod) => (loadedPalette = mod.CommandPalette),
    (error: unknown) => {
      loadingPalette = undefined;
      throw error;
    },
  );
  return loadingPalette;
}

const preloadPalette = () => void loadCommandPalette().catch(() => {});

export function Shell() {
  useWorkspaceEvents();
  useNativeIntegration();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const CommandPalette = useLazyPalette(paletteOpen, () => setPaletteOpen(false));

  useEffect(() => {
    const isEditable = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        // Don't open over another modal dialog; pressing Cmd/Ctrl+K while open toggles closed.
        if (!paletteOpen && topModal()) return;
        // Preserve Ctrl+K editing shortcuts (e.g. kill-to-end-of-line) inside text inputs/editors.
        if (!paletteOpen && e.ctrlKey && !e.metaKey && isEditable(e.target)) return;
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paletteOpen]);

  const { isAdmin } = useViewer();
  const inbox = useConversations();
  const approvals = usePendingApprovals();
  const inboxRows = inbox.data?.firstPage.filter((row) => row.unread > 0 || row.awaitingApproval) ?? [];
  const chatAttention = inboxRows.length;
  const approvalItems = approvals.data?.items ?? [];
  const approvalCount = approvalItems.length;
  // Deduplicate pending approvals against inbox rows so document.title and the Chats badge don't double-count interactive approvals.
  const seen = new Set(inboxRows.map((r) => r.id));
  const extraBackgroundApprovals = approvalItems.filter((item) => !seen.has(item.conversationId)).length;
  const totalAttention = chatAttention + extraBackgroundApprovals;
  useEffect(() => {
    document.title = totalAttention ? `(${totalAttention}) Botyard` : "Botyard";
    return () => {
      document.title = "Botyard";
    };
  }, [totalAttention]);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // A bot's details and the new-chat form are pages with the tab bar; only a thread hides it.
  const inThread = /^\/chats\/(?!new$|bots\/)[^/]+/.test(pathname);
  return (
    <div className="flex h-[var(--app-height,100dvh)] w-full overflow-hidden bg-ground pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] text-ink">
      <SkipLink targetId="main" />
      <Rail
        attention={totalAttention}
        active={railSectionFor(pathname)}
        onOpenPalette={() => setPaletteOpen(true)}
        onPalettePreload={preloadPalette}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <ConnectionBanner />
        {isAdmin && <OutageBanner />}
        <div id="main" tabIndex={-1} className="flex min-h-0 flex-1">
          <Outlet />
        </div>
        {!inThread && <TabBar attention={chatAttention} approvals={approvalCount} active={tabSectionFor(pathname)} />}
      </div>
      {/* Stays mounted once loaded, so closing it returns focus to where it was opened from. */}
      {CommandPalette && <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}

/** The palette component once its code is here; asked for when the palette first opens. */
function useLazyPalette(open: boolean, close: () => void): Palette | undefined {
  const [palette, setPalette] = useState<Palette | undefined>(() => loadedPalette);
  const toast = useToast();
  const failed = useEffectEvent(() => {
    close();
    toast.error("Search couldn't be loaded. Check your connection and try again.");
  });
  useEffect(() => {
    if (!open || palette) return;
    let current = true;
    loadCommandPalette().then(
      (component) => {
        if (current) setPalette(() => component);
      },
      () => {
        if (current) failed();
      },
    );
    return () => {
      current = false;
    };
  }, [open, palette]);
  return palette;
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

const isMacPlatform = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

function Rail({
  active,
  attention,
  onOpenPalette,
  onPalettePreload,
}: {
  active: string | null;
  attention: number;
  onOpenPalette: () => void;
  onPalettePreload: () => void;
}) {
  const { isAdmin, user } = useViewer();
  const shortcut = isMacPlatform() ? "⌘K" : "Ctrl+K";
  return (
    <nav
      aria-label="Primary"
      className="hidden w-[88px] shrink-0 flex-col items-center gap-1 border-r border-line bg-surface px-1.5 py-3 shell:flex"
    >
      <div
        aria-label="Botyard"
        role="img"
        className="mb-1.5 flex size-9 shrink-0 items-center justify-center rounded-control bg-ink font-display text-[15px] font-semibold text-surface"
      >
        B
      </div>
      <button
        type="button"
        aria-label={`Search (${shortcut})`}
        title={`Search (${shortcut})`}
        onClick={onOpenPalette}
        onPointerEnter={onPalettePreload}
        onFocus={onPalettePreload}
        className="mb-1 flex w-full cursor-pointer flex-col items-center justify-center gap-0.5 rounded-control border border-line bg-ground px-1 py-1.5 text-subtle hover:bg-sunken hover:text-ink"
      >
        <Icon.Search size={16} />
        <span aria-hidden="true" className="font-mono text-[10px] leading-tight">
          {shortcut}
        </span>
      </button>
      {visibleNav(sections, isAdmin).map((s) => {
        const badge = s.to === "/chats" ? attention : 0;
        const aria = s.to === "/chats" && attention ? `Chats, ${attention} needing attention` : s.label;
        return (
          <RailLink
            key={s.to}
            to={s.to}
            label={aria}
            shortLabel={s.label}
            icon={
              <span className="relative">
                <s.icon size={19} />
                {badge > 0 && <AttentionCount count={badge} />}
              </span>
            }
            active={active === s.to}
          />
        );
      })}
      <div className="flex-1" />
      <div aria-hidden="true" className="my-1 w-9 border-t border-line" />
      {isAdmin && (
        <RailLink
          to={adminSection.to}
          label={adminSection.label}
          shortLabel={adminSection.label}
          icon={<adminSection.icon size={19} />}
          active={active === adminSection.to}
        />
      )}
      <RailLink
        to={accountSection.to}
        label={`${accountSection.label}: ${user.name}`}
        shortLabel={accountSection.label}
        icon={<PersonAvatar user={user} own size="sm" />}
        active={active === accountSection.to}
      />
    </nav>
  );
}

function RailLink({
  to,
  label,
  shortLabel,
  icon,
  active,
}: {
  to: string;
  label: string;
  shortLabel: string;
  icon: React.ReactNode;
  active: boolean;
}) {
  return (
    <Link
      to={to}
      aria-label={label}
      title={label}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex w-full flex-col items-center justify-center gap-0.5 rounded-control px-1 py-1.5 hover:bg-sunken hover:text-ink hover:no-underline",
        active ? "bg-sunken text-ink" : "text-subtle",
      )}
    >
      {icon}
      <span aria-hidden="true" className="max-w-full truncate text-[11px] font-medium leading-tight">
        {shortLabel}
      </span>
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
        "flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11.5px] font-medium hover:no-underline",
        active ? "text-accent" : "text-subtle",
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
