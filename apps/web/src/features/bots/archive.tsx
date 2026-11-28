/**
 * Archiving and deleting bots: the words, the mutations and the delete
 * confirmation, shared by the roster, the archived list, the bot page and the chat.
 *
 * `GET /api/bots` returns archived bots too (with `archived` set) so their
 * names keep resolving; anything that offers a bot to pick uses `activeBots`.
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import type { Bot, Computer } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS, isArchived } from "@botyard/core/rules";
import { api, ApiError, errorMessage, type List } from "../../lib/api.ts";
import { bytes, clockTime, shortWhen } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotAvatar, Button, Dialog, useToast } from "../../ui/index.ts";
import { useDiscardableMutation } from "./discardable.ts";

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

/** "26 Dec" (or "26 December" with `long`), in the viewer's locale. */
export function purgeDate(bot: Pick<Bot, "archived">, long = false): string {
  return bot.archived ? new Date(bot.archived.purgeAt).toLocaleDateString(undefined, { day: "numeric", month: long ? "long" : "short" }) : "";
}

/** "You archived Quill · Mon 17:30". */
export function archivedDivider(bot: Bot, viewerId: string, now: number): string {
  if (!bot.archived) return "";
  const who = bot.archived.by === viewerId ? "You" : bot.archived.byName || "Someone";
  const when = shortWhen(bot.archived.at, now);
  const time = clockTime(bot.archived.at);
  return `${who} archived ${bot.name} · ${when === time ? `today ${time}` : `${when} ${time}`}`;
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

/** The open "archived, Undo" toast for each bot in this tab, so a later archive or restore can take it away. */
const undoToasts = new Map<string, number>();

/** Restore only the archive the toast was about: not one made later, here or elsewhere. */
async function undoArchive(bot: Bot, archivedAt: number): Promise<{ restored: boolean; bot: Bot }> {
  try {
    return { restored: true, bot: await api.bots.restore(bot.id, archivedAt) };
  } catch (error) {
    if (error instanceof ApiError && error.code === "changed") return { restored: false, bot: await api.bots.get(bot.id) };
    throw error;
  }
}

/**
 * Archive (with a toast offering Undo for 6 seconds) and restore. Errors are
 * toasts. `archive.discard()` takes back an archive still waiting for the
 * connection (see discardable.ts).
 */
export function useBotArchive() {
  const client = useQueryClient();
  const toast = useToast();
  const dropUndo = (botId: string) => {
    const id = undoToasts.get(botId);
    if (id !== undefined) toast.dismiss(id);
    undoToasts.delete(botId);
  };
  const notFound = (err: unknown, bot: Bot) =>
    err instanceof ApiError && err.isNotFound ? `${bot.name} was already deleted for good and can't be restored.` : errorMessage(err);

  const restore = useMutation({
    mutationFn: ({ bot }: { bot: Bot }) => api.bots.restore(bot.id),
    onSuccess: (saved) => {
      dropUndo(saved.id);
      invalidateAfterArchive(client, saved);
      const computer = client.getQueryData<List<Computer>>(qk.computers.list)?.items.find((c) => c.botId === saved.id);
      toast.success(`${saved.name} restored. Routines the archive paused run again${hasSavedFiles(computer) ? " and its saved files are back" : ""}.`);
    },
    onError: (err, { bot }) => toast.error(notFound(err, bot)),
  });

  const undo = useMutation({
    mutationFn: ({ bot, archivedAt }: { bot: Bot; archivedAt: number }) => undoArchive(bot, archivedAt),
    onSuccess: ({ restored, bot }) => {
      invalidateAfterArchive(client, bot);
      if (!restored) toast.show(`${bot.name} changed after you archived it, so nothing was undone.`);
    },
    onError: (err, { bot }) => toast.error(notFound(err, bot)),
  });

  const archive = useDiscardableMutation({
    mutationFn: (bot: Bot) => api.bots.archive(bot.id),
    onSuccess: (saved: Bot) => {
      dropUndo(saved.id);
      invalidateAfterArchive(client, saved);
      const archivedAt = saved.archived?.at;
      const id = toast.show(`${saved.name} archived. Deleted for good in ${RETENTION_DAYS} days.`, "info", {
        durationMs: 6000,
        action:
          archivedAt === undefined
            ? undefined
            : {
                label: "Undo",
                onSelect: () => {
                  undoToasts.delete(saved.id);
                  undo.mutate({ bot: saved, archivedAt });
                },
              },
      });
      undoToasts.set(saved.id, id);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return { archive, restore, undo };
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
 */
export function DeleteBotDialog({ bot, open, onClose, onDeleted }: { bot: Bot | undefined; open: boolean; onClose: () => void; onDeleted?: (bot: Bot) => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const { archive } = useBotArchive();
  const facts = useDeleteFacts(bot, open);
  // False once the dialog has left the screen: a request already sent then reports its outcome as a toast and
  // does not take the person anywhere.
  const shown = useRef(false);
  const remove = useDiscardableMutation({
    mutationFn: (b: Bot) => api.bots.remove(b.id),
    onSuccess: (_, b: Bot) => {
      client.removeQueries({ queryKey: qk.bots.detail(b.id) });
      client.setQueryData<List<Bot>>(qk.bots.list, (old) => (old ? { ...old, items: old.items.filter((x) => x.id !== b.id) } : old));
      invalidateAfterArchive(client);
      toast.success(`${b.name} deleted. Its computer and saved files are gone.`);
      onClose();
      if (shown.current) onDeleted?.(b);
    },
    onError: (err, b) => {
      if (!shown.current) toast.error(`${b.name} was not deleted. ${errorMessage(err)}`);
    },
  });
  // Whatever takes the dialog off the screen without Cancel (the caller closing it, unmounting, or a route change
  // that only hides the column it is in, as on phones) takes back a Delete or archive still waiting for the connection.
  const visible = open && !!bot;
  const { discard: discardRemove } = remove;
  const { discard: discardArchive } = archive;
  useEffect(() => {
    if (!visible) return;
    shown.current = true;
    return () => {
      shown.current = false;
      discardRemove();
      discardArchive();
    };
  }, [visible, discardRemove, discardArchive]);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    if (!shown.current) return;
    shown.current = false;
    discardRemove();
    discardArchive();
    onClose();
  }, [pathname, discardRemove, discardArchive, onClose]);
  // Cancel, Close, Escape and the backdrop: a request still waiting is never sent. One already sent can't be
  // called back, so the dialog stays until it answers.
  const close = () => {
    if (remove.discard() === "sent" || archive.discard() === "sent") return;
    onClose();
  };
  // One action per confirmation: two clicks in the same tick come before the buttons re-render as disabled.
  const once = (start: () => void) => {
    if (!remove.busy() && !archive.busy()) start();
  };
  const sending = (remove.isPending && !remove.isPaused) || (archive.isPending && !archive.isPaused);
  const name = bot?.name ?? "";
  return (
    <Dialog
      open={open && !!bot}
      onClose={close}
      title={
        <span className="flex items-center gap-3">
          {bot && <BotAvatar color={bot.color} glyph={bot.glyph} />}
          Delete {name} permanently?
        </span>
      }
      className="max-shell:mb-0 max-shell:w-screen max-shell:max-w-none max-shell:rounded-b-none max-shell:pb-[env(safe-area-inset-bottom)]"
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2 max-shell:flex-col-reverse">
          {bot && !isArchived(bot) && (
            <Button
              className="max-shell:h-12 shell:mr-auto"
              loading={archive.isPending}
              disabled={remove.isPending}
              onClick={() => {
                once(() => archive.mutate(bot, { onSuccess: close }));
              }}
            >
              Archive instead
            </Button>
          )}
          <Button className="max-shell:h-12" disabled={sending} onClick={close}>
            Cancel
          </Button>
          <Button variant="danger" className="max-shell:h-12" loading={remove.isPending} disabled={archive.isPending} onClick={() => bot && once(() => remove.mutate(bot))}>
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
      {(remove.isPaused || archive.isPaused) && (
        <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
          You're offline. {name} will be {remove.isPaused ? "deleted" : "archived"} when you're back online. Cancel to keep it as it is.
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
