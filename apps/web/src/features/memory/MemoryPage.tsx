import { useEffect, useMemo, useState } from "react";
import { Link, useCanGoBack, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Bot, MemoryEntry, MemoryScope } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { bytes } from "../../lib/format.ts";
import { memoryApi, memoryQk } from "../../lib/memory.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { cn } from "../../lib/cn.ts";
import {
  BotAvatar,
  Button,
  Card,
  Dialog,
  EmptyState,
  ErrorState,
  Icon,
  Input,
  ListSkeleton,
  PageHeader,
  Pill,
  Select,
  useToast,
} from "../../ui/index.ts";
import { formatProvenance, parseMemorySearch } from "./logic.ts";
import { MemoryEditorDialog, type MemoryFormValues } from "./MemoryEditorDialog.tsx";

interface EditorSession {
  scope: MemoryScope;
  botId?: string;
  scopeLabel: string;
  entry?: MemoryEntry;
}

interface DeleteSession {
  scope: MemoryScope;
  botId?: string;
  entry: MemoryEntry;
}

function useDebounced(value: string, ms: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** `/memory`: layered, inspectable and editable memory browser across User, Bot, and Workspace scopes. */
export function MemoryPage() {
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const search = parseMemorySearch(rawSearch);
  const navigate = useNavigate();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const client = useQueryClient();
  const toast = useToast();
  const { user, isAdmin } = useViewer();

  const botsQuery = useQuery({ queryKey: qk.bots.list, queryFn: () => api.bots.list() });
  const allBots = botsQuery.data?.items ?? [];
  const activeBots = useMemo(() => allBots.filter((b) => !b.archived), [allBots]);
  const botsById = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots]);

  const scope: MemoryScope = search.scope ?? "user";
  const selectedBotId = useMemo(() => {
    if (scope !== "bot") return undefined;
    if (search.botId && botsById.has(search.botId)) return search.botId;
    return activeBots[0]?.id ?? allBots[0]?.id;
  }, [scope, search.botId, botsById, activeBots, allBots]);
  const selectedBot = selectedBotId ? botsById.get(selectedBotId) : undefined;

  const urlQ = search.q ?? "";
  const urlTag = search.tag ?? "";
  const [searchText, setSearchText] = useState(urlQ);
  useEffect(() => {
    setSearchText(urlQ);
  }, [urlQ]);
  const debouncedQ = useDebounced(searchText.trim(), 150);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [activeTag, setActiveTag] = useState(urlTag);
  useEffect(() => {
    setActiveTag(urlTag);
  }, [urlTag]);

  const setScope = (nextScope: MemoryScope, nextBotId?: string) => {
    setActiveTag("");
    void navigate({
      to: "/memory",
      search: {
        scope: nextScope,
        ...(nextScope === "bot" && (nextBotId ?? selectedBotId ?? activeBots[0]?.id)
          ? { botId: nextBotId ?? selectedBotId ?? activeBots[0]?.id }
          : {}),
        ...(searchText.trim() ? { q: searchText.trim() } : {}),
      },
      replace: true,
    });
  };

  const memoryEnabled = scope !== "bot" || Boolean(selectedBotId);
  const listQuery = useQuery({
    queryKey: memoryQk.scope(scope, selectedBotId, debouncedQ, activeTag, pinnedOnly),
    queryFn: ({ signal }) =>
      memoryApi.list(scope, {
        ...(selectedBotId ? { botId: selectedBotId } : {}),
        query: {
          ...(debouncedQ ? { q: debouncedQ } : {}),
          ...(activeTag ? { tag: activeTag } : {}),
          ...(pinnedOnly ? { pinned: true } : {}),
        },
        signal,
      }),
    enabled: memoryEnabled,
    // Keep placeholder rows only while refining filters inside the SAME scope + bot.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[2] === scope && prevQuery?.queryKey[3] === (selectedBotId ?? "") ? prev : undefined,
    refetchOnMount: "always",
  });

  const [editorSession, setEditorSession] = useState<EditorSession | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorConflict, setEditorConflict] = useState(false);
  const [reloadingEntry, setReloadingEntry] = useState(false);
  const [deleteSession, setDeleteSession] = useState<DeleteSession | null>(null);

  const saveMutation = useDiscardableMutation({
    mutationFn: async (vars: { session: EditorSession; values: MemoryFormValues }) => {
      const { session, values } = vars;
      if (session.entry) {
        return memoryApi.update(
          session.scope,
          session.entry.id,
          {
            title: values.title,
            content: values.content,
            tags: values.tags,
            pinned: values.pinned,
            ifRevision: session.entry.revision,
          },
          session.botId,
        );
      }
      return memoryApi.create(session.scope, values, session.botId);
    },
    onSuccess: (saved, vars) => {
      void client.invalidateQueries({ queryKey: memoryQk.lists });
      toast.success(vars.session.entry ? `Updated "${saved.title}".` : `Saved "${saved.title}".`);
      if (editorGuard.shown.current) {
        setEditorSession(null);
        setEditorError(null);
        setEditorConflict(false);
      }
    },
    onError: (err) => {
      const msg = errorMessage(err);
      const isConflict = err instanceof ApiError && err.code === "precondition_failed";
      if (isConflict) void client.invalidateQueries({ queryKey: memoryQk.lists });
      if (editorGuard.shown.current) {
        setEditorError(msg);
        setEditorConflict(isConflict);
      } else {
        toast.error(msg);
      }
    },
  });

  const editorGuard = useTakeBack(Boolean(editorSession), [saveMutation], () => {
    setEditorSession(null);
    setEditorError(null);
    setEditorConflict(false);
  });

  const pinMutation = useMutation({
    mutationFn: (vars: { scope: MemoryScope; botId?: string; entry: MemoryEntry }) =>
      memoryApi.update(vars.scope, vars.entry.id, { pinned: !vars.entry.pinned, ifRevision: vars.entry.revision }, vars.botId),
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: memoryQk.lists });
      toast.success(saved.pinned ? `Pinned "${saved.title}".` : `Unpinned "${saved.title}".`);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === "precondition_failed") {
        void client.invalidateQueries({ queryKey: memoryQk.lists });
      }
      toast.error(errorMessage(err));
    },
  });

  const deleteMutation = useDiscardableMutation({
    mutationFn: (session: DeleteSession) =>
      memoryApi.remove(session.scope, session.entry.id, {
        ...(session.botId ? { botId: session.botId } : {}),
        ifRevision: session.entry.revision,
      }),
    onSuccess: (_, session) => {
      void client.invalidateQueries({ queryKey: memoryQk.lists });
      toast.success(`Deleted "${session.entry.title}".`);
      if (deleteGuard.shown.current) setDeleteSession(null);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === "precondition_failed") {
        void client.invalidateQueries({ queryKey: memoryQk.lists });
      }
      toast.error(errorMessage(err));
    },
  });

  const deleteGuard = useTakeBack(Boolean(deleteSession), [deleteMutation], () => {
    setDeleteSession(null);
  });

  const reloadLatestEntry = async () => {
    if (!editorSession?.entry) return;
    setReloadingEntry(true);
    try {
      const latest = await memoryApi.get(editorSession.scope, editorSession.entry.id, {
        ...(editorSession.botId ? { botId: editorSession.botId } : {}),
      });
      if (!editorGuard.shown.current) return;
      setEditorSession({ ...editorSession, entry: latest });
      setEditorError(null);
      setEditorConflict(false);
      void client.invalidateQueries({ queryKey: memoryQk.lists });
    } catch (err) {
      if (!editorGuard.shown.current) return;
      setEditorError(errorMessage(err));
      setEditorConflict(false);
    } finally {
      setReloadingEntry(false);
    }
  };

  const items = listQuery.data?.items ?? [];
  const usage = listQuery.data?.usage;
  const canEdit = listQuery.data?.canEdit ?? (scope === "user" || (scope === "workspace" && isAdmin));

  // Retain tag facets seen for the active (scope, botId) so clicking a tag does not hide sibling tags.
  const scopeTagKey = `${scope}:${selectedBotId ?? ""}`;
  const [knownTagsByScope, setKnownTagsByScope] = useState<{ key: string; tags: string[] }>({ key: scopeTagKey, tags: [] });
  useEffect(() => {
    const isUnfiltered = !debouncedQ && !activeTag && !pinnedOnly;
    setKnownTagsByScope((prev) => {
      const base = prev.key === scopeTagKey && !isUnfiltered ? prev.tags : [];
      const seen = new Map<string, string>();
      for (const tag of base) seen.set(tag.toLowerCase(), tag);
      for (const item of items) {
        for (const tag of item.tags) {
          const k = tag.toLowerCase();
          if (!seen.has(k)) seen.set(k, tag);
        }
      }
      const next = [...seen.values()].sort((a, b) => a.localeCompare(b));
      if (prev.key === scopeTagKey && prev.tags.length === next.length && prev.tags.every((t, i) => t === next[i])) {
        return prev;
      }
      return { key: scopeTagKey, tags: next };
    });
  }, [scopeTagKey, items, debouncedQ, activeTag, pinnedOnly]);

  const availableTags = knownTagsByScope.key === scopeTagKey ? knownTagsByScope.tags : [];

  const scopeLabel =
    scope === "user"
      ? "My memory (private to you)"
      : scope === "bot"
        ? selectedBot
          ? `${selectedBot.name}'s memory`
          : "Bot memory"
        : "Workspace memory";

  const scopeHint =
    scope === "user"
      ? "Private to you. Nobody else — not other members or admins — can see or edit these entries."
      : scope === "bot"
        ? selectedBot
          ? selectedBot.archived
            ? `${selectedBot.name} is archived. Restore it from Bot details to edit its memory.`
            : canEdit
              ? `Shared standing facts and conventions for ${selectedBot.name}. Everyone who chats with it can read them; you can edit them.`
              : `Shared standing facts for ${selectedBot.name}. Read-only — only its creator or an admin can edit them.`
          : "Choose a bot to browse its standing memory."
        : isAdmin
          ? "Shared across all workspace members and bots. As an admin, you can add, edit, and delete entries."
          : "Shared across all workspace members. Read-only — only admins can edit workspace memory.";

  const openCreate = () => {
    setEditorError(null);
    setEditorConflict(false);
    setEditorSession({ scope, botId: selectedBotId, scopeLabel });
  };

  const openEdit = (entry: MemoryEntry) => {
    setEditorError(null);
    setEditorConflict(false);
    setEditorSession({ scope, botId: selectedBotId, scopeLabel, entry });
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={
          // Memory is opened from a chat, a bot's details or More, and the phone apps have no browser Back.
          // Switching scope or bot replaces the history entry, so one step back is where the person came from.
          canGoBack ? (
            <button
              type="button"
              aria-label="Back"
              onClick={() => router.history.back()}
              className="-ml-2 flex size-11 cursor-pointer items-center justify-center rounded-control border-0 bg-transparent text-ink hover:bg-sunken shell:hidden"
            >
              <Icon.Back size={18} />
            </button>
          ) : undefined
        }
        title="Memory"
        subtitle="Inspect and manage lasting facts across your private, bot, and workspace layers."
        actions={
          canEdit && memoryEnabled ? (
            <Button variant="primary" icon={<Icon.Plus size={16} />} onClick={openCreate}>
              Add memory
            </Button>
          ) : undefined
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 p-4 shell:gap-5 shell:p-6">
          {/* Scope switcher */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div role="tablist" aria-label="Memory scope" className="inline-flex rounded-control border border-line bg-surface p-1">
              {(
                [
                  ["user", "My memory"],
                  ["bot", "Bot memory"],
                  ["workspace", "Workspace memory"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={scope === key}
                  onClick={() => setScope(key)}
                  className={cn(
                    "cursor-pointer rounded-[6px] px-3 py-1.5 text-[13px] font-medium transition-colors touch-target",
                    scope === key ? "bg-sunken text-ink" : "text-subtle hover:text-ink",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {usage && (
              <span className="font-mono text-[12px] text-subtle" aria-label="Memory usage">
                {usage.entries} / {usage.maxEntries} entries · {bytes(usage.bytes)} / {bytes(usage.maxBytes)}
              </span>
            )}
          </div>

          {/* Scope context & bot picker */}
          <Card className="flex flex-col gap-3 p-4 shell:flex-row shell:items-center shell:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              {scope === "bot" && selectedBot ? (
                <BotAvatar color={selectedBot.color} glyph={selectedBot.glyph} size="sm" />
              ) : (
                <span className="mt-0.5 text-accent">
                  <Icon.Brain size={18} />
                </span>
              )}
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-[14px] font-semibold">{scopeLabel}</strong>
                  {scope === "user" && <Pill tone="neutral">Private</Pill>}
                  {selectedBot?.archived && <Pill tone="neutral">Archived</Pill>}
                  {!canEdit && scope !== "user" && !selectedBot?.archived && <Pill tone="neutral">Read-only</Pill>}
                </div>
                <p className="m-0 text-[13px] text-subtle">{scopeHint}</p>
              </div>
            </div>

            {scope === "bot" && allBots.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 shell:shrink-0">
                <label htmlFor="memory-bot-select" className="sr-only">
                  Select bot
                </label>
                <Select
                  id="memory-bot-select"
                  aria-label="Select bot"
                  className="max-shell:basis-full shell:w-56"
                  value={selectedBotId ?? ""}
                  onChange={(e) => setScope("bot", e.target.value)}
                >
                  {allBots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                      {b.archived ? " (archived)" : ""}
                    </option>
                  ))}
                </Select>
                {/* An archived bot can't be messaged; its details page finds the old chat. */}
                {selectedBot && !selectedBot.archived && <OpenChatButton key={selectedBot.id} bot={selectedBot} />}
                {selectedBot && (
                  <Link
                    to="/chats/bots/$botId"
                    params={{ botId: selectedBot.id }}
                    className="inline-flex items-center rounded-control px-2 text-[13px] font-medium text-accent hover:underline touch-target"
                  >
                    Bot details
                  </Link>
                )}
              </div>
            )}
          </Card>

          {/* Search and filter controls */}
          {memoryEnabled && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1">
                <Icon.Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
                <Input
                  type="search"
                  aria-label="Search memories"
                  placeholder="Search title, content, or tags…"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  className="pl-9"
                />
              </div>
              <Button
                variant={pinnedOnly ? "primary" : "secondary"}
                size="sm"
                icon={<Icon.Pin size={14} />}
                aria-pressed={pinnedOnly}
                onClick={() => setPinnedOnly((p) => !p)}
              >
                Pinned
              </Button>
              {activeTag && (
                <Button variant="ghost" size="sm" onClick={() => setActiveTag("")}>
                  Tag: #{activeTag} ×
                </Button>
              )}
            </div>
          )}

          {availableTags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" aria-label="Filter by tag">
              {availableTags.map((tag) => {
                const selected = activeTag.toLowerCase() === tag.toLowerCase();
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setActiveTag(selected ? "" : tag)}
                    className={cn(
                      "cursor-pointer rounded-full border px-2.5 py-0.5 text-[12px] transition-colors",
                      selected
                        ? "border-accent bg-accent text-on-accent"
                        : "border-line bg-surface text-subtle hover:text-ink",
                    )}
                  >
                    #{tag}
                  </button>
                );
              })}
            </div>
          )}

          {/* Content area */}
          {scope === "bot" && botsQuery.isPending ? (
            <ListSkeleton rows={3} label="Loading bots" />
          ) : scope === "bot" && botsQuery.isError ? (
            <ErrorState
              title="Couldn't load bots"
              message={errorMessage(botsQuery.error)}
              onRetry={() => void botsQuery.refetch()}
            />
          ) : scope === "bot" && allBots.length === 0 ? (
            <EmptyState
              icon={<Icon.Bots size={28} />}
              title="No bots yet"
            >
              Create a bot first to store bot-specific standing memories.
            </EmptyState>
          ) : listQuery.isError ? (
            <ErrorState
              title="Couldn't load memory"
              message={errorMessage(listQuery.error)}
              onRetry={() => void listQuery.refetch()}
            />
          ) : listQuery.isPending ? (
            <ListSkeleton rows={4} label="Loading memories" />
          ) : items.length === 0 ? (
            <EmptyState
              icon={<Icon.Brain size={28} />}
              title={debouncedQ || pinnedOnly || activeTag ? "No matching memories" : `No entries in ${scopeLabel}`}
              action={
                canEdit && !debouncedQ && !pinnedOnly && !activeTag ? (
                  <Button variant="primary" icon={<Icon.Plus size={16} />} onClick={openCreate}>
                    Add first memory
                  </Button>
                ) : undefined
              }
            >
              {debouncedQ || pinnedOnly || activeTag
                ? "Try clearing your search or filters."
                : scope === "user"
                  ? "Save preferences, background facts, or conventions you want bots to remember privately for you."
                  : scope === "bot"
                    ? "Store standing conventions or domain facts for this bot. Pin entries to include them at the start of new conversations."
                    : "Store workspace-wide facts and team conventions every bot can reference."}
            </EmptyState>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Memory entries">
              {items.map((entry) => (
                <MemoryRow
                  key={entry.id}
                  entry={entry}
                  bots={botsById}
                  currentUserId={user.id}
                  canEdit={canEdit}
                  pinning={pinMutation.isPending && pinMutation.variables?.entry.id === entry.id}
                  onTogglePin={() => pinMutation.mutate({ scope, botId: selectedBotId, entry })}
                  onEdit={() => openEdit(entry)}
                  onDelete={() => setDeleteSession({ scope, botId: selectedBotId, entry })}
                />
              ))}
            </ul>
          )}
        </div>
      </div>

      <MemoryEditorDialog
        open={Boolean(editorSession)}
        entry={editorSession?.entry}
        scopeLabel={editorSession?.scopeLabel ?? scopeLabel}
        saving={saveMutation.isPending}
        sending={editorGuard.sending}
        paused={editorGuard.paused}
        error={editorError}
        conflict={editorConflict}
        reloading={reloadingEntry}
        onReloadLatest={editorSession?.entry ? () => void reloadLatestEntry() : undefined}
        onClose={editorGuard.close}
        onSave={(values) => {
          if (!editorSession) return;
          setEditorError(null);
          setEditorConflict(false);
          editorGuard.once(() => saveMutation.mutate({ session: editorSession, values }));
        }}
      />

      <Dialog
        open={Boolean(deleteSession)}
        onClose={deleteGuard.close}
        title="Delete memory?"
        description={deleteSession ? `"${deleteSession.entry.title}" will be permanently removed.` : undefined}
        footer={
          <>
            <Button variant="ghost" disabled={deleteGuard.sending} onClick={deleteGuard.close}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={deleteMutation.isPending}
              onClick={() => deleteSession && deleteGuard.once(() => deleteMutation.mutate(deleteSession))}
            >
              Delete
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <p className="m-0 text-[13px] text-subtle">
            Bots will no longer see this entry in live memory lookups or conversation snapshots.
          </p>
          {deleteGuard.paused && (
            <p role="status" className="m-0 text-[13px] text-subtle">
              You're offline. This memory will be deleted when you're back online. Cancel to keep it.
            </p>
          )}
        </div>
      </Dialog>
    </main>
  );
}

/** Opens the viewer's chat with the bot whose memory is shown. */
function OpenChatButton({ bot }: { bot: Bot }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const toast = useToast();
  const open = useMutation({
    // The server returns the viewer's existing direct chat with this bot when there is one.
    mutationFn: () => api.conversations.create({ kind: "direct", botIds: [bot.id] }),
    onSuccess: (chat) => {
      client.setQueryData(qk.conversations.detail(chat.id), chat);
      void client.invalidateQueries({ queryKey: qk.conversations.list });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  return (
    <Button
      size="sm"
      icon={<Icon.Chats size={14} />}
      loading={open.isPending}
      aria-label={`Open chat with ${bot.name}`}
      onClick={() =>
        // Navigating from the call, not the hook: it is skipped if the person has left or picked another bot meanwhile.
        open.mutate(undefined, {
          onSuccess: (chat) => void navigate({ to: "/chats/$conversationId", params: { conversationId: chat.id } }),
        })
      }
    >
      Open chat
    </Button>
  );
}

function MemoryRow({
  entry,
  bots,
  currentUserId,
  canEdit,
  pinning,
  onTogglePin,
  onEdit,
  onDelete,
}: {
  entry: MemoryEntry;
  bots: ReadonlyMap<string, Bot>;
  currentUserId: string;
  canEdit: boolean;
  pinning: boolean;
  onTogglePin: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const provenance = formatProvenance(entry, bots, currentUserId);
  return (
    <li>
      <Card className="flex flex-col gap-2.5 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <h3 className="m-0 text-[15px] font-semibold text-ink">{entry.title}</h3>
            {entry.pinned && (
              <Pill tone="accent">
                <Icon.Pin size={11} />
                Pinned
              </Pill>
            )}
          </div>
          {canEdit && (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                loading={pinning}
                aria-label={entry.pinned ? `Unpin ${entry.title}` : `Pin ${entry.title}`}
                onClick={onTogglePin}
              >
                {entry.pinned ? "Unpin" : "Pin"}
              </Button>
              <Button size="sm" variant="ghost" aria-label={`Edit ${entry.title}`} onClick={onEdit}>
                Edit
              </Button>
              <Button size="sm" variant="ghost" aria-label={`Delete ${entry.title}`} onClick={onDelete}>
                Delete
              </Button>
            </div>
          )}
        </div>

        <p className="m-0 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-ink">{entry.content}</p>

        {entry.tags.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {entry.tags.map((tag) => (
              <Pill key={tag} tone="neutral">
                #{tag}
              </Pill>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-subtle">
          <span>
            {provenance.label}
            {provenance.conversationId && (
              <>
                {" · "}
                <Link
                  to="/chats/$conversationId"
                  params={{ conversationId: provenance.conversationId }}
                  className="text-accent hover:underline"
                >
                  View source chat
                </Link>
              </>
            )}
          </span>
          <span>Updated {formatTimestamp(entry.updatedAt)}</span>
          {entry.createdAt !== entry.updatedAt && <span>Created {formatTimestamp(entry.createdAt)}</span>}
          <span className="font-mono">rev {entry.revision}</span>
        </div>
      </Card>
    </li>
  );
}
