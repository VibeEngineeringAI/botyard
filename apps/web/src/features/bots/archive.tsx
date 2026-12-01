/**
 * Archiving and deleting bots: the words, the mutations and the delete
 * confirmation, shared by the roster, the archived list, the bot page and the chat.
 *
 * `GET /api/bots` returns archived bots too (with `archived` set) so their
 * names keep resolving; anything that offers a bot to pick uses `activeBots`.
 */
import { useMutationState, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useSyncExternalStore } from "react";
import type { Bot, Computer } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS, isArchived } from "@botyard/core/rules";
import { api, ApiError, errorMessage, type List } from "../../lib/api.ts";
import { bytes } from "../../lib/format.ts";
import { formatDate, formatShortWhen, formatTime, isSameDay } from "../../lib/time.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotAvatar, Button, Dialog, useToast } from "../../ui/index.ts";
import { useDiscardableMutation, type CallHandle, type CallOptions, type DiscardResult } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";

const DAY = 86_400_000;
export const RETENTION_DAYS = Math.round(BOT_ARCHIVE_RETENTION_MS / DAY);

/** Bots that may be offered to pick: not archived, plus any in `keep` (an existing choice keeps its name). */
export function activeBots<B extends Pick<Bot, "id" | "archived">>(bots: readonly B[], keep: readonly (string | undefined)[] = []): B[] {
  return bots.filter((b) => !isArchived(b) || keep.includes(b.id));
}

/** Whole days until it is deleted for good, rounded up; 0 once due. */
export function daysLeft(bot: Pick<Bot, "archived">, now: number): number {
  return bot.archived ? Math.max(0, Math.ceil((bot.archived.purgeAt - now) / DAY)) : 0;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "27 days left" (desktop list). */
export function daysLeftLabel(bot: Pick<Bot, "archived">, now: number): string {
  const n = daysLeft(bot, now);
  return n === 0 ? "Deleted today" : `${plural(n, "day")} left`;
}

/** "Deleted in 27 days" (phone list). */
export function deletedInLabel(bot: Pick<Bot, "archived">, now: number): string {
  const n = daysLeft(bot, now);
  return n === 0 ? "Deleted today" : `Deleted in ${plural(n, "day")}`;
}

/** Seven days or fewer left: the count is shown in the danger colour. */
export function purgeSoon(bot: Pick<Bot, "archived">, now: number): boolean {
  return daysLeft(bot, now) <= 7;
}

/** "just now", "5 min ago", "3 hours ago", "3 days ago". */
export function agoLabel(at: number, now: number): string {
  const ms = Math.max(0, now - at);
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ago`;
  if (ms < DAY) return `${plural(Math.floor(ms / 3_600_000), "hour")} ago`;
  return `${plural(Math.floor(ms / DAY), "day")} ago`;
}

/** "you" for the viewer, otherwise the name stored with the archive. */
export function archiverName(bot: Bot, viewerId: string): string {
  if (!bot.archived) return "";
  return bot.archived.by === viewerId ? "you" : bot.archived.byName || "someone";
}

/** "Archived by you · 3 days ago". */
export function archivedByLine(bot: Bot, viewerId: string, now: number): string {
  return bot.archived ? `Archived by ${archiverName(bot, viewerId)} · ${agoLabel(bot.archived.at, now)}` : "";
}

/** "Dec 26" (or "December 26, 2026" with `long`), in the viewer's locale and zone. */
export function purgeDate(bot: Pick<Bot, "archived">, long = false): string {
  return bot.archived ? formatDate(bot.archived.purgeAt, { style: long ? "long" : "short" }) : "";
}

/** "You archived Quill · Mon 5:30 PM" (or "today 5:30 PM"), in the viewer's time format. */
export function archivedDivider(bot: Bot, viewerId: string, now: number): string {
  if (!bot.archived) return "";
  const who = bot.archived.by === viewerId ? "You" : bot.archived.byName || "Someone";
  const time = formatTime(bot.archived.at);
  return `${who} archived ${bot.name} · ${isSameDay(bot.archived.at, now) ? `today ${time}` : `${formatShortWhen(bot.archived.at, now)} ${time}`}`;
}

/**
 * Who else can restore it, for people who can't. Members are not given other
 * people's names, so the creator is described rather than named.
 */
export function restoreHint(bot: Bot): string {
  return bot.createdBy ? "Only the person who created it or an admin can restore it." : "Only an admin can restore it.";
}

/** Everything archiving, restoring or deleting a bot changes. */
export function invalidateAfterArchive(client: QueryClient, saved?: Bot) {
  if (saved) {
    client.setQueryData(qk.bots.detail(saved.id), saved);
    client.setQueryData<List<Bot>>(qk.bots.list, (old) => (old ? { ...old, items: old.items.map((b) => (b.id === saved.id ? saved : b)) } : old));
  }
  void client.invalidateQueries({ queryKey: qk.bots.all });
  void client.invalidateQueries({ queryKey: qk.routines.all });
  void client.invalidateQueries({ queryKey: qk.computers.all });
  void client.invalidateQueries({ queryKey: qk.conversations.all });
}

/** Whether restoring brings files back: only a computer with a saved snapshot has any. */
export function hasSavedFiles(computer: Computer | undefined): boolean {
  return !!computer?.lastSnapshot;
}

export type BotLifecycleAction = "archive" | "restore" | "undo" | "delete";

export interface PendingBotLifecycle {
  action: BotLifecycleAction;
  botId: string;
  isPaused: boolean;
}

const BOT_LIFECYCLE_KEY = ["bot-lifecycle"] as const;
const lifecycleKey = (action: BotLifecycleAction) => [...BOT_LIFECYCLE_KEY, action] as const;

interface DiscardableCall {
  vars?: Bot | { bot?: Bot };
  ticket?: { state?: "waiting" | "sent" | "discarded" };
}

function parseLifecycle(mutation: { options: { mutationKey?: readonly unknown[] }; state: { status: string; isPaused: boolean; variables: unknown } }): PendingBotLifecycle | undefined {
  if (mutation.state.status !== "pending") return undefined;
  const call = mutation.state.variables as DiscardableCall | undefined;
  if (call?.ticket?.state === "discarded") return undefined;
  const action = mutation.options.mutationKey?.[1];
  if (action !== "archive" && action !== "restore" && action !== "undo" && action !== "delete") return undefined;
  const vars = call?.vars;
  const botId =
    vars && typeof vars === "object"
      ? "id" in vars && typeof vars.id === "string"
        ? vars.id
        : "bot" in vars && vars.bot && typeof vars.bot.id === "string"
          ? vars.bot.id
          : undefined
      : undefined;
  if (!botId) return undefined;
  return { action, botId, isPaused: mutation.state.isPaused };
}

/** Synchronous check for any live (waiting offline or in flight) lifecycle action on `botId`, ignoring discarded calls. */
export function pendingBotLifecycle(client: QueryClient, botId: string): PendingBotLifecycle | undefined {
  for (const m of client.getMutationCache().findAll({ mutationKey: BOT_LIFECYCLE_KEY, status: "pending" })) {
    const entry = parseLifecycle(m);
    if (entry && entry.botId === botId) return entry;
  }
  return undefined;
}

/** Notifies `useBotLifecycle` / `useBotLifecycles` when a waiting ticket is discarded without resetting the cache entry. */
let lifecycleVersion = 0;
const lifecycleListeners = new Set<() => void>();
function notifyLifecycleChange() {
  lifecycleVersion++;
  for (const fn of lifecycleListeners) fn();
}
function subscribeLifecycle(fn: () => void) {
  lifecycleListeners.add(fn);
  return () => {
    lifecycleListeners.delete(fn);
  };
}
function useLifecycleVersion() {
  return useSyncExternalStore(subscribeLifecycle, () => lifecycleVersion);
}

/** Reactive pending lifecycle action for a single bot anywhere in this tab, ignoring discarded calls. */
export function useBotLifecycle(botId: string | undefined): PendingBotLifecycle | undefined {
  useLifecycleVersion();
  const entries = useMutationState({
    filters: {
      mutationKey: BOT_LIFECYCLE_KEY,
      status: "pending",
      predicate: (m) => {
        if (!botId) return false;
        const entry = parseLifecycle(m);
        return !!entry && entry.botId === botId;
      },
    },
    select: (m) => parseLifecycle(m),
  });
  return entries.find((e): e is PendingBotLifecycle => !!e);
}

/** Reactive map of all bots with a pending lifecycle action in this tab, ignoring discarded calls. */
export function useBotLifecycles(): Map<string, PendingBotLifecycle> {
  useLifecycleVersion();
  const entries = useMutationState({
    filters: {
      mutationKey: BOT_LIFECYCLE_KEY,
      status: "pending",
      predicate: (m) => !!parseLifecycle(m),
    },
    select: (m) => parseLifecycle(m),
  });
  const map = new Map<string, PendingBotLifecycle>();
  for (const entry of entries) if (entry && !map.has(entry.botId)) map.set(entry.botId, entry);
  return map;
}

/** The open "archived, Undo" toast for each bot, scoped per QueryClient. */
const undoToastsByClient = new WeakMap<QueryClient, Map<string, number>>();
/** The open "You're offline…" toast dismiss callback for each bot, scoped per QueryClient. */
const offlineToastsByClient = new WeakMap<QueryClient, Map<string, () => void>>();

function mapFor<V>(store: WeakMap<QueryClient, Map<string, V>>, client: QueryClient): Map<string, V> {
  let map = store.get(client);
  if (!map) {
    map = new Map();
    store.set(client, map);
  }
  return map;
}

function dismissOfflineToast(client: QueryClient, botId: string) {
  const map = offlineToastsByClient.get(client);
  const dismiss = map?.get(botId);
  if (!dismiss) return;
  map?.delete(botId);
  dismiss();
}

const lifecycleParticiple: Record<BotLifecycleAction, string> = {
  archive: "archived",
  restore: "restored",
  undo: "un-archived",
  delete: "deleted",
};

function waitingSentence(name: string, pending: PendingBotLifecycle): string {
  const verb = lifecycleParticiple[pending.action];
  if (pending.isPaused) return `${name} is waiting to be ${verb}. Cancel that first, or wait until you're back online.`;
  return `${name} is already being ${verb}.`;
}

/** Restore only the archive the toast was about: not one made later, here or elsewhere. */
async function undoArchive(bot: Bot, archivedAt: number): Promise<{ restored: boolean; bot: Bot }> {
  try {
    return { restored: true, bot: await api.bots.restore(bot.id, archivedAt) };
  } catch (error) {
    if (error instanceof ApiError && error.code === "changed") return { restored: false, bot: await api.bots.get(bot.id) };
    throw error;
  }
}

const IDLE_HANDLE: CallHandle = { discard: () => "idle" };

/**
 * Archive (with a toast offering Undo for 6 seconds), restore and undo. Errors are
 * toasts. Each mutation is discardable while waiting offline; when a call pauses waiting
 * for the connection (unless `offlineToast` is false, as in DeleteBotDialog which shows
 * the status inline), a sticky info toast offers Cancel and is dismissed once the call is
 * sent, settles or is discarded.
 */
export function useBotArchive({ offlineToast = true }: { offlineToast?: boolean } = {}) {
  const client = useQueryClient();
  const toast = useToast();
  const archiveToasts = useRef(new Set<() => void>());
  const restoreToasts = useRef(new Set<() => void>());
  const undoToasts = useRef(new Set<() => void>());
  const dropUndo = useCallback(
    (botId: string) => {
      const toasts = mapFor(undoToastsByClient, client);
      const id = toasts.get(botId);
      if (id !== undefined) toast.dismiss(id);
      toasts.delete(botId);
    },
    [client, toast],
  );
  const notFound = (err: unknown, bot: Bot) =>
    err instanceof ApiError && err.isNotFound ? `${bot.name} was already deleted for good and can't be restored.` : errorMessage(err);

  const showOfflineToast = useCallback(
    (bot: Bot, action: "archive" | "restore" | "undo", discard: () => DiscardResult, tracked: Set<() => void>) => {
      dismissOfflineToast(client, bot.id);
      const map = mapFor(offlineToastsByClient, client);
      const cancelledMessage = action === "undo" ? `${bot.name} stays archived.` : `${bot.name} was not ${lifecycleParticiple[action]}.`;
      const id = toast.show(`You're offline. ${bot.name} will be ${lifecycleParticiple[action]} when you're back online.`, "info", {
        durationMs: null,
        action: {
          label: "Cancel",
          onSelect: () => {
            if (discard() === "discarded") toast.show(cancelledMessage);
          },
        },
      });
      const dismiss = () => {
        if (map.get(bot.id) === dismiss) map.delete(bot.id);
        tracked.delete(dismiss);
        toast.dismiss(id);
      };
      map.set(bot.id, dismiss);
      tracked.add(dismiss);
      return dismiss;
    },
    [client, toast],
  );

  const startCall = useCallback(
    <D, V>(
      bot: Bot,
      action: "archive" | "restore" | "undo",
      showToast: boolean,
      tracked: Set<() => void>,
      rawMutate: (vars: V, options?: CallOptions<D, V>) => CallHandle,
      vars: V,
      options?: CallOptions<D, V>,
    ): CallHandle => {
      let dismiss: (() => void) | undefined;
      let rawHandle: CallHandle | undefined;
      const clearToast = () => {
        const fn = dismiss;
        dismiss = undefined;
        fn?.();
      };
      const wrapped: CallHandle = {
        discard: () => {
          clearToast();
          const result = rawHandle ? rawHandle.discard() : "idle";
          if (result === "discarded") notifyLifecycleChange();
          return result;
        },
      };
      rawHandle = rawMutate(vars, {
        ...options,
        onPause: (h) => {
          rawHandle = h;
          if (showToast) dismiss = showOfflineToast(bot, action, wrapped.discard, tracked);
          options?.onPause?.(wrapped);
        },
        onSuccess: (data, v) => {
          clearToast();
          options?.onSuccess?.(data, v);
        },
        onError: (err, v) => {
          clearToast();
          options?.onError?.(err, v);
        },
      });
      return wrapped;
    },
    [showOfflineToast],
  );

  const rawRestore = useDiscardableMutation({
    mutationKey: lifecycleKey("restore"),
    mutationFn: ({ bot }: { bot: Bot }) => {
      dismissOfflineToast(client, bot.id);
      return api.bots.restore(bot.id);
    },
    onSuccess: (saved) => {
      dismissOfflineToast(client, saved.id);
      dropUndo(saved.id);
      invalidateAfterArchive(client, saved);
      const computer = client.getQueryData<List<Computer>>(qk.computers.list)?.items.find((c) => c.botId === saved.id);
      toast.success(`${saved.name} restored. Routines the archive paused run again${hasSavedFiles(computer) ? " and its saved files are back" : ""}.`);
    },
    onError: (err, { bot }) => {
      dismissOfflineToast(client, bot.id);
      toast.error(notFound(err, bot));
    },
  });

  const rawUndo = useDiscardableMutation({
    mutationKey: lifecycleKey("undo"),
    mutationFn: ({ bot, archivedAt }: { bot: Bot; archivedAt: number }) => {
      dismissOfflineToast(client, bot.id);
      return undoArchive(bot, archivedAt);
    },
    onSuccess: ({ restored, bot }) => {
      dismissOfflineToast(client, bot.id);
      invalidateAfterArchive(client, bot);
      if (!restored) toast.show(`${bot.name} changed after you archived it, so nothing was undone.`);
    },
    onError: (err, { bot }) => {
      dismissOfflineToast(client, bot.id);
      toast.error(notFound(err, bot));
    },
  });

  const { mutate: rawUndoMutate, discard: rawUndoDiscard } = rawUndo;
  const mutateUndo = useCallback(
    (vars: { bot: Bot; archivedAt: number }, options?: CallOptions<{ restored: boolean; bot: Bot }, { bot: Bot; archivedAt: number }>): CallHandle => {
      if (pendingBotLifecycle(client, vars.bot.id)) return IDLE_HANDLE;
      return startCall(vars.bot, "undo", true, undoToasts.current, rawUndoMutate, vars, options);
    },
    [client, rawUndoMutate, startCall],
  );
  const discardUndo = useCallback((): DiscardResult => {
    for (const d of [...undoToasts.current]) d();
    const result = rawUndoDiscard();
    if (result === "discarded") notifyLifecycleChange();
    return result;
  }, [rawUndoDiscard]);

  const rawArchive = useDiscardableMutation({
    mutationKey: lifecycleKey("archive"),
    mutationFn: (bot: Bot) => {
      dismissOfflineToast(client, bot.id);
      return api.bots.archive(bot.id);
    },
    onSuccess: (saved: Bot) => {
      dismissOfflineToast(client, saved.id);
      dropUndo(saved.id);
      invalidateAfterArchive(client, saved);
      const archivedAt = saved.archived?.at;
      const toasts = mapFor(undoToastsByClient, client);
      const id = toast.show(`${saved.name} archived. Deleted for good in ${RETENTION_DAYS} days.`, "info", {
        durationMs: 6000,
        action:
          archivedAt === undefined
            ? undefined
            : {
                label: "Undo",
                onSelect: () => {
                  toasts.delete(saved.id);
                  mutateUndo({ bot: saved, archivedAt });
                },
              },
      });
      toasts.set(saved.id, id);
    },
    onError: (err, bot) => {
      dismissOfflineToast(client, bot.id);
      toast.error(errorMessage(err));
    },
  });

  const { mutate: rawArchiveMutate, discard: rawArchiveDiscard } = rawArchive;
  const mutateArchive = useCallback(
    (bot: Bot, options?: CallOptions<Bot, Bot>): CallHandle => {
      if (pendingBotLifecycle(client, bot.id)) return IDLE_HANDLE;
      return startCall(bot, "archive", offlineToast, archiveToasts.current, rawArchiveMutate, bot, options);
    },
    [client, offlineToast, rawArchiveMutate, startCall],
  );
  const discardArchive = useCallback((): DiscardResult => {
    for (const d of [...archiveToasts.current]) d();
    const result = rawArchiveDiscard();
    if (result === "discarded") notifyLifecycleChange();
    return result;
  }, [rawArchiveDiscard]);

  const { mutate: rawRestoreMutate, discard: rawRestoreDiscard } = rawRestore;
  const mutateRestore = useCallback(
    (vars: { bot: Bot }, options?: CallOptions<Bot, { bot: Bot }>): CallHandle => {
      if (pendingBotLifecycle(client, vars.bot.id)) return IDLE_HANDLE;
      dropUndo(vars.bot.id);
      return startCall(vars.bot, "restore", true, restoreToasts.current, rawRestoreMutate, vars, options);
    },
    [client, dropUndo, rawRestoreMutate, startCall],
  );
  const discardRestore = useCallback((): DiscardResult => {
    for (const d of [...restoreToasts.current]) d();
    const result = rawRestoreDiscard();
    if (result === "discarded") notifyLifecycleChange();
    return result;
  }, [rawRestoreDiscard]);

  return {
    archive: { ...rawArchive, mutate: mutateArchive, discard: discardArchive },
    restore: { ...rawRestore, mutate: mutateRestore, discard: discardRestore },
    undo: { ...rawUndo, mutate: mutateUndo, discard: discardUndo },
  };
}

/** What deleting a bot erases, from what the viewer can see. */
export function useDeleteFacts(bot: Bot | undefined, open: boolean) {
  const { isAdmin } = useViewer();
  const computers = useQuery({ queryKey: qk.computers.list, queryFn: api.computers.list, retry: false, enabled: open && !!bot });
  // Members see only their own routines, so a count would be wrong: admins only.
  const routines = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list, retry: false, enabled: open && !!bot && isAdmin });
  if (!bot) return { computerLine: "", routineLine: undefined, routineCount: undefined };
  const computer = computers.data?.items.find((c) => c.botId === bot.id);
  const routineCount = isAdmin && routines.data ? routines.data.items.filter((r) => r.botId === bot.id).length : undefined;
  return {
    computerLine: computerLine(bot, computer, computers.isPending && open),
    routineLine: routineCount === undefined ? undefined : routineCount === 0 ? "No routines use it." : `${plural(routineCount, "routine stops", "routines stop")} for good.`,
    routineCount,
  };
}

/** Bytes kept for a computer: the last snapshot as stored, else the disk size. Undefined when unknown. */
export function savedBytes(computer: Computer | undefined): number | undefined {
  if (!computer) return undefined;
  if (computer.lastSnapshot) return computer.lastSnapshot.storedBytes ?? computer.lastSnapshot.bytes;
  return undefined;
}

function computerLine(bot: Bot, computer: Computer | undefined, loading: boolean): string {
  if (computer) {
    const size = savedBytes(computer);
    return size !== undefined ? `Its computer and ${bytes(size)} of saved files are erased.` : "Its computer and saved files are erased.";
  }
  if (loading || bot.computer.enabled) return "Its computer and saved files are erased.";
  return "It has no computer, so no files are erased.";
}

/**
 * "Delete <name> permanently?": a centred dialog on desktop, a sheet at the
 * bottom on phones. Offers "Archive instead" unless the bot already is.
 *
 * Each opening (and each bot) gets its own mounted instance, so an already-sent
 * Delete for an earlier bot can never close or navigate away from a later
 * confirmation, and its error never bleeds into it.
 */
export function DeleteBotDialog({ bot, open, onClose, onDeleted }: { bot: Bot | undefined; open: boolean; onClose: () => void; onDeleted?: (bot: Bot) => void }) {
  if (!open || !bot) return null;
  return <DeleteBotDialogOpen key={bot.id} bot={bot} onClose={onClose} onDeleted={onDeleted} />;
}

function DeleteBotDialogOpen({ bot, onClose, onDeleted }: { bot: Bot; onClose: () => void; onDeleted?: (bot: Bot) => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const { archive } = useBotArchive({ offlineToast: false });
  const facts = useDeleteFacts(bot, true);
  const rawRemove = useDiscardableMutation({
    mutationKey: lifecycleKey("delete"),
    mutationFn: (b: Bot) => api.bots.remove(b.id),
    onSuccess: (_, b: Bot) => {
      const toasts = undoToastsByClient.get(client);
      const undoId = toasts?.get(b.id);
      if (undoId !== undefined) toast.dismiss(undoId);
      toasts?.delete(b.id);
      client.removeQueries({ queryKey: qk.bots.detail(b.id) });
      client.setQueryData<List<Bot>>(qk.bots.list, (old) => (old ? { ...old, items: old.items.filter((x) => x.id !== b.id) } : old));
      invalidateAfterArchive(client);
      toast.success(`${b.name} deleted. Its computer and saved files are gone.`);
      if (guard.shown.current) {
        onClose();
        onDeleted?.(b);
      }
    },
    onError: (err, b) => {
      if (!guard.shown.current) toast.error(`${b.name} was not deleted. ${errorMessage(err)}`);
    },
  });
  const { discard: rawRemoveDiscard } = rawRemove;
  const discardRemove = useCallback((): DiscardResult => {
    const result = rawRemoveDiscard();
    if (result === "discarded") notifyLifecycleChange();
    return result;
  }, [rawRemoveDiscard]);
  const remove = { ...rawRemove, discard: discardRemove };
  const guard = useTakeBack(true, [remove, archive], onClose);
  const pending = useBotLifecycle(bot.id);
  const otherPending = pending && !remove.isPending && !archive.isPending ? pending : undefined;
  // One action per confirmation, and never while another lifecycle action for this bot is waiting or in flight.
  const once = (start: () => void) => {
    if (pendingBotLifecycle(client, bot.id)) return;
    guard.once(start);
  };
  const name = bot.name;
  return (
    <Dialog
      open
      onClose={guard.close}
      title={
        <span className="flex items-center gap-3">
          <BotAvatar color={bot.color} glyph={bot.glyph} />
          Delete {name} permanently?
        </span>
      }
      className="max-shell:mb-0 max-shell:w-screen max-shell:max-w-none max-shell:rounded-b-none max-shell:pb-[env(safe-area-inset-bottom)]"
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2 max-shell:flex-col-reverse">
          {!isArchived(bot) && (
            <Button
              className="max-shell:h-12 shell:mr-auto"
              loading={archive.isPending}
              disabled={remove.isPending || !!otherPending}
              onClick={() => {
                once(() =>
                  archive.mutate(bot, {
                    onSuccess: () => {
                      if (guard.shown.current) onClose();
                    },
                  }),
                );
              }}
            >
              Archive instead
            </Button>
          )}
          <Button className="max-shell:h-12" disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          <Button variant="danger" className="max-shell:h-12" loading={remove.isPending} disabled={archive.isPending || !!otherPending} onClick={() => once(() => remove.mutate(bot))}>
            Delete {name}
          </Button>
        </div>
      }
    >
      <ul className="m-0 flex flex-col gap-1.5 pl-[18px] text-[14px]">
        <li>{facts.computerLine}</li>
        {facts.routineLine && <li>{facts.routineLine}</li>}
        <li>Chats with {name} stay readable, but no one can message it.</li>
        <li>Group chats {name} is in become read-only, for the other bots too.</li>
      </ul>
      <p className="m-0 mt-3 text-[14px] font-semibold text-danger">This can't be undone.</p>
      {guard.paused && (
        <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
          You're offline. {name} will be {remove.isPaused ? "deleted" : "archived"} when you're back online. Cancel to keep it as it is.
        </p>
      )}
      {otherPending && (
        <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
          {waitingSentence(name, otherPending)}
        </p>
      )}
      {remove.error && (
        <p role="alert" className="m-0 mt-3 text-[13px] text-danger">
          {errorMessage(remove.error)}
        </p>
      )}
    </Dialog>
  );
}
