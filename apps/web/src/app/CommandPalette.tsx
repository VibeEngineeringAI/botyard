import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Bot, Conversation } from "@botyard/core";
import { api, errorMessage } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { closeModalDialog, showModalDialog } from "../lib/modals.ts";
import { qk } from "../lib/queryKeys.ts";
import { useTheme } from "../lib/theme.ts";
import { useViewer } from "../lib/viewer.tsx";
import { usePendingApprovals } from "../features/approvals/hooks.ts";
import { inboxOptions } from "../features/chat/hooks.ts";
import { BotAvatar, Icon, Pill, useToast } from "../ui/index.ts";
import { LibraryIcon } from "../ui/libraryIcons.tsx";
import { ModelsIcon, UsageIcon } from "../ui/modelIcons.tsx";

type PaletteGroup = "Quick actions" | "Navigation" | "Bots & Chats" | "Routines";

interface PaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  subtitle?: string;
  keywords?: string[];
  badge?: string;
  icon: ReactNode;
  onSelect: () => void;
}

const GROUP_ORDER: readonly PaletteGroup[] = ["Quick actions", "Navigation", "Bots & Chats", "Routines"];

/**
 * Global Cmd/Ctrl+K command palette.
 * Lazily enables bots/routines/conversations queries only while open so mounting
 * it in Shell never adds background traffic.
 */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<Element | null>(null);
  const wasOpenRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const listboxId = useId();

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const navigate = useNavigate();
  const client = useQueryClient();
  const toast = useToast();
  const { user, isAdmin } = useViewer();
  const { resolved, setPreference } = useTheme();

  const botsQuery = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list, enabled: open });
  const routinesQuery = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list, enabled: open });
  const personalInbox = useInfiniteQuery({ ...inboxOptions("personal"), enabled: open });
  const approvalsQuery = usePendingApprovals();
  const approvalCount = approvalsQuery.data?.items.length ?? 0;

  if (open && !wasOpenRef.current && typeof document !== "undefined") {
    openerRef.current = document.activeElement;
  }

  useEffect(() => {
    wasOpenRef.current = open;
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) showModalDialog(dialog);
      setQuery("");
      setActiveIndex(0);
      queueMicrotask(() => inputRef.current?.focus());
    } else if (dialog.open) {
      closeModalDialog(dialog);
      const back = openerRef.current;
      if (back instanceof HTMLElement && back.isConnected) back.focus();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      if (dialog?.open) closeModalDialog(dialog);
    };
  }, []);

  const go = useCallback(
    (to: string, params?: Record<string, string>) => {
      onClose();
      void navigate({ to, ...(params ? { params } : {}) } as never);
    },
    [navigate, onClose],
  );

  const openBotChat = useCallback(
    (bot: Bot, existing?: Conversation) => {
      onClose();
      if (existing) {
        void navigate({ to: "/chats/$conversationId", params: { conversationId: existing.id } });
        return;
      }
      void api.conversations
        .create({ kind: "direct", botIds: [bot.id] })
        .then((created) => {
          client.setQueryData(qk.conversations.detail(created.id), created);
          void client.invalidateQueries({ queryKey: qk.conversations.list });
          void navigate({ to: "/chats/$conversationId", params: { conversationId: created.id } });
        })
        .catch((err) => toast.error(errorMessage(err)));
    },
    [client, navigate, onClose, toast],
  );

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    // 1. Quick actions
    items.push(
      {
        id: "action:new-chat",
        group: "Quick actions",
        label: "New bot",
        subtitle: "Name it and open its chat",
        keywords: ["create", "bot", "chat", "new"],
        icon: <Icon.Plus size={16} />,
        onSelect: () => go("/chats/new"),
      },
      {
        id: "action:new-routine",
        group: "Quick actions",
        label: "New routine",
        subtitle: "Schedule or trigger a bot automatically",
        keywords: ["create", "automation", "schedule", "cron"],
        icon: <Icon.Routines size={16} />,
        onSelect: () => go("/routines/new"),
      },
      {
        id: "action:approvals",
        group: "Quick actions",
        label: "Pending approvals",
        subtitle: approvalCount > 0 ? `${approvalCount} waiting for review` : "Review approval requests",
        keywords: ["approve", "shield", "security", "requests"],
        badge: approvalCount > 0 ? String(approvalCount) : undefined,
        icon: <Icon.Shield size={16} />,
        onSelect: () => go("/approvals"),
      },
      {
        id: "action:toggle-theme",
        group: "Quick actions",
        label: "Toggle theme",
        subtitle: resolved === "dark" ? "Switch to light mode" : "Switch to dark mode",
        keywords: ["dark", "light", "appearance", "color", "mode"],
        icon: resolved === "dark" ? <Icon.Sun size={16} /> : <Icon.Moon size={16} />,
        onSelect: () => {
          setPreference(resolved === "dark" ? "light" : "dark");
          onClose();
        },
      },
    );

    // 2. Navigation
    items.push(
      {
        id: "nav:chats",
        group: "Navigation",
        label: "Chats",
        subtitle: "Direct and group conversations",
        keywords: ["messages", "conversations", "bots"],
        icon: <Icon.Chats size={16} />,
        onSelect: () => go("/chats"),
      },
      {
        id: "nav:routines",
        group: "Navigation",
        label: "Routines",
        subtitle: "Work bots do on a schedule",
        keywords: ["automations", "schedules", "cron"],
        icon: <Icon.Routines size={16} />,
        onSelect: () => go("/routines"),
      },
      {
        id: "nav:webhooks",
        group: "Navigation",
        label: "Webhooks",
        subtitle: "Start a bot from another app",
        keywords: ["automations", "hooks", "triggers", "http"],
        icon: <Icon.Webhooks size={16} />,
        onSelect: () => go("/webhooks"),
      },
      {
        id: "nav:library",
        group: "Navigation",
        label: "Library",
        subtitle: "Knowledge · Files",
        keywords: ["knowledge", "files", "uploads", "documents"],
        icon: <LibraryIcon size={16} />,
        onSelect: () => go("/library"),
      },
      {
        id: "nav:memory",
        group: "Navigation",
        label: "Memory",
        subtitle: "Knowledge",
        keywords: ["knowledge", "notes", "context", "facts"],
        icon: <Icon.Brain size={16} />,
        onSelect: () => go("/memory"),
      },
      {
        id: "nav:marketplace",
        group: "Navigation",
        label: "Marketplace",
        subtitle: "Skills and MCP servers",
        keywords: ["skills", "mcp", "plugins", "integrations"],
        icon: <Icon.Marketplace size={16} />,
        onSelect: () => go("/marketplace"),
      },
      {
        id: "nav:computers",
        group: "Navigation",
        label: "Computers",
        subtitle: "Bot Linux VMs",
        keywords: ["vm", "linux", "desktop", "machines"],
        icon: <Icon.Computers size={16} />,
        onSelect: () => go("/computers"),
      },
      {
        id: "nav:account",
        group: "Navigation",
        label: "Account",
        subtitle: "Profile, notifications, password & this device",
        keywords: ["profile", "device", "theme", "server", "password", "sign out", "preferences"],
        icon: <Icon.User size={16} />,
        onSelect: () => go("/account"),
      },
    );

    if (isAdmin) {
      items.push(
        {
          id: "nav:models",
          group: "Navigation",
          label: "Models",
          subtitle: "Admin · Providers, profiles & policies",
          keywords: ["admin", "providers", "profiles", "policies", "routing", "llm"],
          icon: <ModelsIcon size={16} />,
          onSelect: () => go("/models"),
        },
        {
          id: "nav:usage",
          group: "Navigation",
          label: "Usage",
          subtitle: "Admin · Spend and tokens",
          keywords: ["admin", "cost", "billing", "tokens", "analytics"],
          icon: <UsageIcon size={16} />,
          onSelect: () => go("/usage"),
        },
        {
          id: "nav:settings",
          group: "Navigation",
          label: "Workspace Settings",
          subtitle: "Admin · Storage, server & users",
          keywords: ["admin", "storage", "server", "users", "workspace", "settings"],
          icon: <Icon.Settings size={16} />,
          onSelect: () => go("/settings"),
        },
      );
    }

    // 3. Bots & Chats
    const bots = botsQuery.data?.items ?? [];
    const botsById = new Map<string, Bot>(bots.map((b) => [b.id, b]));
    const conversations: Conversation[] = [];
    const seenConv = new Set<string>();
    for (const page of personalInbox.data?.pages ?? []) {
      for (const row of page.items) {
        if (seenConv.has(row.id)) continue;
        seenConv.add(row.id);
        conversations.push(row);
      }
    }

    const directByBot = new Map<string, Conversation>();
    for (const c of conversations) {
      if (c.kind === "direct" && c.ownerId === user.id && c.botIds[0] && !directByBot.has(c.botIds[0])) {
        directByBot.set(c.botIds[0], c);
      }
    }

    const visibleBots = bots.filter(
      (bot) => !bot.archived && (bot.createdBy === user.id || bot.createdBy === undefined || directByBot.has(bot.id)),
    );
    for (const bot of visibleBots) {
      const existing = directByBot.get(bot.id);
      items.push({
        id: `bot:${bot.id}`,
        group: "Bots & Chats",
        label: bot.name,
        subtitle: bot.role || "Direct chat",
        keywords: ["bot", "chat", "dm", bot.role].filter(Boolean),
        icon: <BotAvatar color={bot.color} glyph={bot.glyph} size="xs" />,
        onSelect: () => openBotChat(bot, existing),
      });
    }

    for (const c of conversations) {
      if (c.kind !== "group") continue;
      const memberNames = c.botIds
        .map((id) => botsById.get(id)?.name)
        .filter((name): name is string => Boolean(name));
      items.push({
        id: `chat:${c.id}`,
        group: "Bots & Chats",
        label: c.title || memberNames.join(", ") || "Group chat",
        subtitle: memberNames.length > 0 ? `Group · ${memberNames.join(", ")}` : "Group chat",
        keywords: ["group", "chat", ...memberNames],
        icon: <Icon.Group size={16} />,
        onSelect: () => go("/chats/$conversationId", { conversationId: c.id }),
      });
    }

    // 4. Routines
    for (const routine of routinesQuery.data?.items ?? []) {
      const botName = botsById.get(routine.botId)?.name;
      const parts = [botName, routine.enabled ? undefined : "Paused"].filter(Boolean);
      items.push({
        id: `routine:${routine.id}`,
        group: "Routines",
        label: routine.name,
        subtitle: parts.length > 0 ? parts.join(" · ") : "Routine",
        keywords: ["routine", "automation", ...(botName ? [botName] : [])],
        icon: <Icon.Routines size={16} />,
        onSelect: () => go("/routines/$routineId", { routineId: routine.id }),
      });
    }

    return items;
  }, [
    approvalCount,
    botsQuery.data,
    go,
    isAdmin,
    onClose,
    openBotChat,
    personalInbox.data,
    resolved,
    routinesQuery.data,
    setPreference,
    user.id,
  ]);

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return allItems;
    return allItems.filter((item) => {
      const haystack = `${item.label} ${item.subtitle ?? ""} ${item.group} ${(item.keywords ?? []).join(" ")}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }, [allItems, query]);

  const clampedIndex = filtered.length === 0 ? -1 : Math.min(activeIndex, filtered.length - 1);
  const activeItem = clampedIndex >= 0 ? filtered[clampedIndex] : undefined;

  useEffect(() => {
    if (!open || !activeItem) return;
    const el = optionRefs.current.get(activeItem.id);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeItem]);

  const grouped = useMemo(() => {
    const map = new Map<PaletteGroup, { item: PaletteItem; index: number }[]>();
    filtered.forEach((item, index) => {
      let bucket = map.get(item.group);
      if (!bucket) {
        bucket = [];
        map.set(item.group, bucket);
      }
      bucket.push({ item, index });
    });
    return GROUP_ORDER.filter((group) => map.has(group)).map((group) => ({
      group,
      entries: map.get(group)!,
    }));
  }, [filtered]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i + 1) % filtered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex(filtered.length - 1);
    } else if (e.key === "Enter") {
      if (activeItem) {
        e.preventDefault();
        activeItem.onSelect();
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="mx-auto mt-[min(12vh,96px)] mb-auto w-[min(560px,calc(100vw-24px))] max-h-[min(540px,calc(100dvh-48px))] rounded-panel border border-line bg-surface p-0 text-ink shadow-xl backdrop:bg-scrim"
    >
      {open && (
        <div className="flex max-h-[min(540px,calc(100dvh-48px))] flex-col">
          <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
            <Icon.Search size={17} className="shrink-0 text-subtle" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listboxId}
              aria-activedescendant={activeItem ? `${listboxId}-${activeItem.id}` : undefined}
              aria-autocomplete="list"
              aria-label="Search commands, bots, chats and routines"
              placeholder="Search commands, bots, chats, routines…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={onKeyDown}
              className="min-w-0 flex-1 border-0 bg-transparent text-[14px] text-ink outline-none placeholder:text-subtle"
            />
            <kbd className="hidden rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-subtle sm:inline">
              Esc
            </kbd>
          </div>
          <div
            id={listboxId}
            role="listbox"
            aria-label="Command results"
            className="min-h-0 flex-1 overflow-y-auto p-2"
          >
            {grouped.length === 0 ? (
              <p className="m-0 px-3 py-8 text-center text-[13px] text-subtle">
                No matching commands, chats or routines.
              </p>
            ) : (
              grouped.map(({ group, entries }) => {
                const headingId = `${listboxId}-group-${group.replace(/\s+/g, "-").toLowerCase()}`;
                return (
                  <div key={group} role="group" aria-labelledby={headingId} className="mb-2 last:mb-0">
                    <div id={headingId} className="px-2.5 py-1 label-caps">
                      {group}
                    </div>
                    {entries.map(({ item, index }) => {
                      const active = index === clampedIndex;
                      return (
                        <div
                          key={item.id}
                          id={`${listboxId}-${item.id}`}
                          ref={(node) => {
                            if (node) optionRefs.current.set(item.id, node);
                            else optionRefs.current.delete(item.id);
                          }}
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => setActiveIndex(index)}
                          onClick={() => item.onSelect()}
                          className={cn(
                            "flex cursor-pointer items-center gap-2.5 rounded-control px-2.5 py-2 text-[13.5px] text-ink",
                            active && "bg-sunken outline-2 -outline-offset-2 outline-accent",
                          )}
                        >
                          <span className="flex size-5 shrink-0 items-center justify-center text-subtle">
                            {item.icon}
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate font-medium">{item.label}</span>
                            {item.subtitle && (
                              <span className="truncate text-[12px] text-subtle">{item.subtitle}</span>
                            )}
                          </span>
                          {item.badge && (
                            <Pill tone="accent" mono>
                              {item.badge}
                            </Pill>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })
            )}
          </div>
          <div className="flex items-center justify-between border-t border-line px-3.5 py-2 text-[11.5px] text-subtle">
            <span>↑↓ Navigate · ↵ Select · Esc Close</span>
            <span className="font-mono">{filtered.length} {filtered.length === 1 ? "result" : "results"}</span>
          </div>
        </div>
      )}
    </dialog>
  );
}
