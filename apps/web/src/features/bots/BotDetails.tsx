import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { Suspense, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import type { Bot, Computer, PublicWebhookEndpoint, Routine } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotAvatar, Button, ErrorState, Icon, Input, ListSkeleton, PageHeader, Pill, Skeleton, StatusPill, Switch, useToast } from "../../ui/index.ts";
import { useDevicePush } from "../account/devicePush.ts";
import { lazyPage } from "../../app/routeLoading.ts";
import { useScreenSession } from "../browser/useScreenSession.ts";
import { BotSubtitleLine } from "../chat/BotSubtitle.tsx";
import { inboxOptions, useBotCapabilities, useComputersByBot, useRoutines } from "../chat/hooks.ts";
import { canOperate } from "../computers/model.ts";
import { oneShot } from "../computers/oneShot.ts";
import { EnabledSwitch } from "../routines/EnabledSwitch.tsx";
import { formatRunTime } from "../routines/model.ts";
import { describeTrigger } from "../routines/trigger.tsx";

// The live view and its frame decoder load only when a desktop is actually shown.
const ScreenView = lazyPage(() => import("../browser/ScreenView.tsx"), "ScreenView");

/**
 * `/chats/bots/$botId`: the calm, concise view of one bot.
 * Dense configuration (model routing, computer sizing, voice, approvals, instructions, archive/delete)
 * lives one step further at `/chats/bots/$botId/advanced`.
 */
export function BotDetailsPage() {
  const { botId } = useParams({ from: "/chats/bots/$botId" });
  // Links and bookmarks from when this address was the settings page: its sections are one step further now.
  const oldSection = useLocation({ select: (l) => l.hash === "connections" });
  if (oldSection) return <Navigate to="/chats/bots/$botId/advanced" params={{ botId }} hash="connections" replace />;
  return <BotDetails key={botId} botId={botId} />;
}

export function BotDetails({ botId }: { botId: string }) {
  const botQuery = useQuery({ queryKey: qk.bots.detail(botId), queryFn: () => api.bots.get(botId) });

  if (botQuery.error) {
    const notFound = botQuery.error instanceof ApiError && botQuery.error.isNotFound;
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title="Bot" leading={<BackToList />} />
        <ErrorState
          title={notFound ? "This bot doesn't exist" : "Couldn't load this bot"}
          message={notFound ? "It may have been deleted. Pick another bot from the list." : errorMessage(botQuery.error)}
          onRetry={notFound ? undefined : () => void botQuery.refetch()}
        />
      </main>
    );
  }

  if (botQuery.isPending) {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title="Bot" leading={<BackToList />} />
        <ListSkeleton rows={6} label="Loading bot" />
      </main>
    );
  }

  const bot = botQuery.data;
  if (bot.archived) {
    return <Navigate to="/chats/bots/$botId/advanced" params={{ botId }} replace />;
  }

  return <BotDetailsContent bot={bot} />;
}

function BackToList() {
  return (
    <Link
      to="/chats"
      aria-label="Back to chats"
      className="-ml-2 flex size-11 shrink-0 items-center justify-center rounded-control text-ink hover:bg-sunken shell:hidden"
    >
      <Icon.Back size={18} />
    </Link>
  );
}

/** Inline edit glyph matching `src/ui/icons.tsx` stroke style. */
function PencilIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

// A row inside a card. Hover is the app's own (`bg-sunken`, as in the chat list): it darkens in both themes.
const cardRowClass =
  "-mx-2 flex min-h-11 items-center gap-3 rounded-control px-2 py-2 text-ink no-underline transition-colors hover:bg-sunken hover:no-underline";

// The small link at the right of a card's label. A full touch target on phones without making the label row taller.
const asideLinkClass = "-my-3 inline-flex items-center justify-end text-[13px] font-medium touch-target";

function BotDetailsContent({ bot }: { bot: Bot }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const routines = useRoutines();

  const openChat = useDiscardableMutation({
    // The server returns the existing direct chat with this bot when there is one.
    mutationFn: (botId: string) => api.conversations.create({ kind: "direct", botIds: [botId] }),
    onSuccess: (conversation) => {
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      // Answered after the person went elsewhere: don't pull them into the chat.
      if (page.shown.current) void navigate({ to: "/chats/$conversationId", params: { conversationId: conversation.id } });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  // Leaving the page takes back an Open chat still waiting for the connection (see lib/takeBack.ts).
  const page = useTakeBack(true, [openChat], () => {});

  const handleOpenChat = () => page.once(() => openChat.mutate(bot.id));

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader title="Bot details" leading={<BackToList />} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-4 p-4 pb-10 shell:gap-5 shell:p-6">
          <IdentityCard bot={bot} openingChat={openChat.isPending} onOpenChat={handleOpenChat} />
          {openChat.isPaused && (
            <OfflineNotice onCancel={() => openChat.discard()}>
              You're offline. Your chat with {bot.name} will open when you're back online.
            </OfflineNotice>
          )}
          <DesktopSection bot={bot} openingChat={openChat.isPending} onOpenChat={handleOpenChat} />
          <RoutinesSection bot={bot} routines={routines} />
          <WebhooksSection bot={bot} routines={routines} />
          <NotificationsSection />
          <MoreSection bot={bot} />
        </div>
      </div>
    </main>
  );
}

function OfflineNotice({ children, onCancel }: { children: ReactNode; onCancel: () => void }) {
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
      <span className="flex min-w-0 flex-1 items-start gap-2">
        <Icon.Info size={16} className="mt-0.5 shrink-0 text-accent" />
        <span>{children}</span>
      </span>
      <Button size="sm" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

/** A standard Botyard section card with its small-caps label inside, matching Account and Advanced settings. */
function SectionCard({
  title,
  aside,
  children,
  className,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className={cn("flex min-w-0 flex-col gap-3 rounded-panel border border-line bg-surface p-4 shell:p-5", className)}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id={id} className="m-0 label-caps">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function InlineErrorRow({
  message,
  onRetry,
  extraAction,
}: {
  message: string;
  onRetry: () => void;
  extraAction?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-danger/35 bg-danger/[0.06] px-3 py-2.5 text-[13px]"
    >
      <span className="flex min-w-0 flex-1 items-start gap-2 text-ink">
        <Icon.Alert size={15} className="mt-0.5 shrink-0 text-danger" />
        <span className="min-w-0">{message}</span>
      </span>
      <div className="flex shrink-0 items-center gap-2">
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
        {extraAction}
      </div>
    </div>
  );
}

function IdentityCard({
  bot,
  openingChat,
  onOpenChat,
}: {
  bot: Bot;
  openingChat: boolean;
  onOpenChat: () => void;
}) {
  const { mayManage } = useViewer();
  const client = useQueryClient();
  const canManage = mayManage(bot.createdBy);

  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(bot.name);
  const [renameError, setRenameError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const nameInputId = useId();
  const renameErrorId = useId();

  useEffect(() => {
    if (renaming) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [renaming]);

  const restoreFocusToRename = () => {
    requestAnimationFrame(() => renameButtonRef.current?.focus());
  };

  const toast = useToast();
  const rename = useDiscardableMutation({
    mutationFn: (name: string) => api.bots.update(bot.id, { name }),
    onSuccess: (saved) => {
      client.setQueryData(qk.bots.detail(bot.id), saved);
      void client.invalidateQueries({ queryKey: qk.bots.list });
      if (!page.shown.current) return;
      setRenaming(false);
      setRenameError(null);
      restoreFocusToRename();
    },
    onError: (err, name) => {
      // Refused after the person left the page: the field is gone, so say it where they are.
      if (!page.shown.current) return toast.error(`${bot.name} was not renamed to ${name}. ${errorMessage(err)}`);
      setRenameError(errorMessage(err));
      nameInputRef.current?.focus();
    },
  });
  // Leaving the page takes back a rename still waiting for the connection.
  const page = useTakeBack(true, [rename], () => {});
  const renamePaused = rename.isPaused;
  useEffect(() => {
    // The field is disabled while a save waits for the connection; keep focus in the form, on the way out of it.
    if (renamePaused) cancelButtonRef.current?.focus();
  }, [renamePaused]);

  const beginRename = () => {
    setDraftName(bot.name);
    setRenameError(null);
    setRenaming(true);
  };

  const cancelRename = () => {
    // A request already on its way can't be called back; the form stays until it answers.
    if (rename.discard() === "sent") return;
    setRenaming(false);
    setDraftName(bot.name);
    setRenameError(null);
    restoreFocusToRename();
  };

  const submitRename = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (rename.busy()) return;
    const trimmed = draftName.trim();
    if (!trimmed) return;
    if (trimmed === bot.name) {
      cancelRename();
      return;
    }
    setRenameError(null);
    rename.mutate(trimmed);
  };

  const trimmedDraft = draftName.trim();

  return (
    <section
      aria-label={bot.name}
      className="flex flex-wrap items-center gap-4 rounded-panel border border-line bg-surface p-4 shell:p-5"
    >
      <BotAvatar color={bot.color} glyph={bot.glyph} size="xl" />

      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {canManage && renaming ? (
          <form
            noValidate
            onSubmit={submitRename}
            // On the form, so Escape also cancels from Save or Cancel, not only from the field.
            onKeyDown={(e) => {
              if (e.key === "Escape" && !rename.isSending) {
                e.preventDefault();
                cancelRename();
              }
            }}
            className="flex flex-col gap-2"
          >
            {/* The card keeps its heading while the name is a field. */}
            <h2 className="sr-only">{bot.name}</h2>
            <label htmlFor={nameInputId} className="sr-only">
              Bot name
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                ref={nameInputRef}
                id={nameInputId}
                value={draftName}
                maxLength={40}
                disabled={rename.isPending}
                aria-invalid={renameError ? true : undefined}
                aria-describedby={renameError ? renameErrorId : undefined}
                className="min-w-[140px] flex-1"
                onChange={(e) => {
                  setDraftName(e.target.value);
                  if (renameError) setRenameError(null);
                }}
              />
              <div className="flex items-center gap-1.5">
                {/* Saving the name it already has just closes the field, so only an empty name blocks Enter. */}
                <Button type="submit" variant="primary" loading={rename.isPending} disabled={trimmedDraft.length === 0}>
                  Save
                </Button>
                <Button ref={cancelButtonRef} variant="ghost" disabled={rename.isSending} onClick={cancelRename}>
                  Cancel
                </Button>
              </div>
            </div>
            {rename.isPaused && (
              <p role="status" className="m-0 text-[12px] text-subtle">
                You're offline. The new name will be saved when you're back online. Cancel to keep {bot.name}.
              </p>
            )}
            {renameError && (
              <p id={renameErrorId} role="alert" className="m-0 text-[12px] text-danger">
                {renameError}
              </p>
            )}
          </form>
        ) : canManage ? (
          <h2 aria-label={bot.name} className="m-0 flex min-w-0 items-center">
            <button
              ref={renameButtonRef}
              type="button"
              aria-label={`Rename ${bot.name}`}
              onClick={beginRename}
              className="group -ml-1.5 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-control px-1.5 py-0.5 text-left font-display text-[20px] font-semibold leading-tight text-ink transition-colors hover:bg-sunken touch-target"
            >
              <span className="truncate">{bot.name}</span>
              <PencilIcon size={14} className="shrink-0 text-subtle transition-colors group-hover:text-ink" />
            </button>
          </h2>
        ) : (
          <h2 className="m-0 truncate font-display text-[20px] font-semibold leading-tight text-ink">
            {bot.name}
          </h2>
        )}

        <BotSubtitleLine bot={bot} />

        {!canManage && (
          <p className="m-0 text-[12px] text-subtle">
            {bot.createdBy ? "Only its creator or an admin can change it." : "Only an admin can change it."}
          </p>
        )}
      </div>

      <div className="flex basis-full flex-wrap items-center gap-2 sm:basis-auto">
        <Button
          variant={renaming ? "secondary" : "primary"}
          icon={<Icon.Chats size={16} />}
          loading={openingChat}
          onClick={onOpenChat}
        >
          Open chat
        </Button>
      </div>
    </section>
  );
}

function DesktopSection({
  bot,
  openingChat,
  onOpenChat,
}: {
  bot: Bot;
  openingChat: boolean;
  onOpenChat: () => void;
}) {
  if (!bot.computer.enabled) {
    return (
      <SectionCard title="Desktop">
        <p className="m-0 text-[13px] text-subtle">
          {bot.name} has no computer. Turn one on in{" "}
          <Link to="/chats/bots/$botId/advanced" params={{ botId: bot.id }}>
            advanced settings
          </Link>
          .
        </p>
      </SectionCard>
    );
  }

  return <EnabledDesktopSection bot={bot} openingChat={openingChat} onOpenChat={onOpenChat} />;
}

function EnabledDesktopSection({
  bot,
  openingChat,
  onOpenChat,
}: {
  bot: Bot;
  openingChat: boolean;
  onOpenChat: () => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  const computers = useComputersByBot();
  const computer = computers.byBot.get(bot.id);
  const state = computer?.state ?? "stopped";
  const live = canOperate({ state });

  const start = useMutation({
    ...oneShot,
    mutationFn: () => api.computers.start(bot.id),
    onSuccess: (c: Computer) => {
      client.setQueryData(qk.computers.detail(c.id), c);
      void client.invalidateQueries({ queryKey: qk.computers.all });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  // When operable, `ScreenView` shows its own Live/Private control pill; avoid doubling it with a computer pill.
  return (
    <SectionCard title="Desktop" aside={computers.data && !live ? <StatusPill state={state} /> : undefined}>
      {computers.isPending ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : computers.isError && !computers.data ? (
        <InlineErrorRow
          message={`Couldn't load desktop status. ${errorMessage(computers.error)}`}
          onRetry={() => void computers.refetch()}
        />
      ) : live ? (
        // Mounted once the computer can show a screen, so a page opened while it boots connects when it is ready.
        <LiveDesktop bot={bot} openingChat={openingChat} onOpenChat={onOpenChat} />
      ) : state === "booting" || state === "stopping" ? (
        <p role="status" className="m-0 text-[13px] text-subtle">
          {state === "booting"
            ? `${bot.name}'s computer is starting. Its desktop will show here when it is ready.`
            : `${bot.name}'s computer is stopping.`}
        </p>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className={cn("m-0 min-w-0 flex-1 text-[13px]", state === "failed" && computer?.error ? "text-danger" : "text-subtle")}>
            {state === "failed" && computer?.error
              ? computer.error
              : `${bot.name}'s computer is off. Start it to watch the desktop or take control.`}
          </p>
          <Button size="sm" icon={<Icon.Play size={14} />} loading={start.isPending} onClick={() => start.mutate()}>
            Start
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** False while the tab is in the background (another tab, a minimised window, a locked phone). */
function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => true);
}

/**
 * The live screen of a running computer. It is a stream the server keeps encoding for as long as it is open, so it is
 * only open while someone can see it: a tab left in the background lets go of it, unless this person is the one
 * controlling the browser (letting go then would hand control back mid-task).
 */
function LiveDesktop({ bot, openingChat, onOpenChat }: { bot: Bot; openingChat: boolean; onOpenChat: () => void }) {
  const { user, mayManage } = useViewer();
  const visible = usePageVisible();
  // The viewer's own chat with this bot, read from the inbox the chat list keeps fresh: asking for every loaded
  // page again just because this page opened would be the most expensive request here.
  // No `select`: the inbox's own structural sharing (by row) would be applied to the selected value too.
  const chat = useInfiniteQuery({ ...inboxOptions("personal"), refetchOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const chatId = useMemo(() => {
    for (const page of chat.data?.pages ?? []) {
      const own = page.items.find((c) => c.kind === "direct" && c.botIds[0] === bot.id && c.ownerId === user.id);
      if (own) return own.id;
    }
    return undefined;
  }, [chat.data, bot.id, user.id]);
  const session = useScreenSession(chatId ?? "", { botId: bot.id, enabled: !!chatId });
  const controlling = session.data?.mode === "human-control" && session.data.controller?.userId === user.id;
  // The same rule as in the chat (ThreadPage): a browser signed in as the bot is for the people who manage it.
  const canTakeControl = !bot.computer.browser || bot.computer.browser.profile !== "bot" || mayManage(bot.createdBy);
  // Kept as one element so a new message in the inbox, which re-renders this lookup, doesn't re-render the screen.
  const screen = useMemo(
    () => (chatId ? <ScreenView conversationId={chatId} botId={bot.id} botName={bot.name} canTakeControl={canTakeControl} /> : null),
    [chatId, bot.id, bot.name, canTakeControl],
  );

  if (chat.isPending) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-4 w-44" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  if (chat.isError && !chat.data) {
    return (
      <InlineErrorRow
        message={`Couldn't check your chats. ${errorMessage(chat.error)}`}
        onRetry={() => void chat.refetch()}
        extraAction={
          <Button size="sm" loading={openingChat} onClick={onOpenChat}>
            Open chat
          </Button>
        }
      />
    );
  }
  if (!chatId) {
    // Not among the chats loaded so far (or there is none yet). A chat is never created just to show a screen.
    return (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="m-0 min-w-0 flex-1 text-[13px] text-subtle">You can watch {bot.name}'s desktop from your chat with it.</p>
        <Button size="sm" icon={<Icon.Chats size={14} />} loading={openingChat} onClick={onOpenChat}>
          Open chat
        </Button>
      </div>
    );
  }
  if (!visible && !controlling) return <Skeleton className="h-48 w-full" />;
  return <Suspense fallback={<Skeleton className="h-48 w-full" />}>{screen}</Suspense>;
}

function RoutinesSection({
  bot,
  routines,
}: {
  bot: Bot;
  routines: ReturnType<typeof useRoutines>;
}) {
  const { isAdmin } = useViewer();
  const items = useMemo(
    () => (routines.data?.items ?? []).filter((r) => r.botId === bot.id),
    [routines.data, bot.id],
  );

  return (
    <SectionCard
      title="Routines"
      aside={
        <Link to="/routines/new" className={asideLinkClass}>
          New routine
        </Link>
      }
    >
      {routines.isPending ? (
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3.5 w-60" />
        </div>
      ) : routines.isError && !routines.data ? (
        <InlineErrorRow
          message={`Couldn't load routines. ${errorMessage(routines.error)}`}
          onRetry={() => void routines.refetch()}
        />
      ) : items.length === 0 ? (
        <p className="m-0 text-[13px] text-subtle">
          {isAdmin ? `No routines run ${bot.name}.` : `You have no routines for ${bot.name}.`}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {items.map((routine) => (
            <RoutineRow key={routine.id} routine={routine} />
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function RoutineRow({ routine }: { routine: Routine }) {
  const tz = routine.trigger.type === "schedule" ? routine.trigger.timezone : undefined;
  return (
    <li className="py-1 first:pt-0 last:pb-0">
      <div className={cn("relative", cardRowClass)}>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Link
            to="/routines/$routineId"
            params={{ routineId: routine.id }}
            className="truncate text-[14px] font-medium text-ink no-underline after:absolute after:inset-0 after:rounded-control hover:no-underline focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-accent focus-visible:after:outline-offset-2"
          >
            {routine.name}
          </Link>
          <div className="flex flex-col gap-0.5 text-[12.5px] text-subtle sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-1.5">
            <span className="truncate">{describeTrigger(routine)}</span>
            {routine.enabled && routine.nextRunAt !== undefined ? (
              <>
                <span aria-hidden="true" className="hidden sm:inline">·</span>
                <span className="whitespace-nowrap">Next {formatRunTime(routine.nextRunAt, tz)}</span>
              </>
            ) : !routine.enabled ? (
              <>
                <span aria-hidden="true" className="hidden sm:inline">·</span>
                <span className="whitespace-nowrap">Paused</span>
              </>
            ) : null}
          </div>
        </div>
        {/* Above the row's stretched link so the switch stays clickable and is never inside a link. */}
        <div className="relative z-10 flex shrink-0 items-center">
          <EnabledSwitch r={routine} />
        </div>
        <Icon.ChevronRight size={16} className="pointer-events-none shrink-0 text-subtle" />
      </div>
    </li>
  );
}

function WebhooksSection({
  bot,
  routines,
}: {
  bot: Bot;
  routines: ReturnType<typeof useRoutines>;
}) {
  const { isAdmin } = useViewer();
  const webhooks = useQuery({ queryKey: qk.webhooks.list, queryFn: api.webhooks.list });

  const botRoutinesById = useMemo(() => {
    const map = new Map<string, Routine>();
    for (const r of routines.data?.items ?? []) {
      if (r.botId === bot.id) map.set(r.id, r);
    }
    return map;
  }, [routines.data, bot.id]);

  const hasRoutineTargets = useMemo(
    () => (webhooks.data?.items ?? []).some((w) => w.target.type === "routine"),
    [webhooks.data],
  );

  const items = useMemo(
    () =>
      (webhooks.data?.items ?? []).filter((w) =>
        w.target.type === "bot" ? w.target.botId === bot.id : botRoutinesById.has(w.target.routineId),
      ),
    [webhooks.data, bot.id, botRoutinesById],
  );

  const waitingForRoutines = routines.isPending && hasRoutineTargets;
  const routineMatchUnavailable = routines.isError && !routines.data && hasRoutineTargets;

  return (
    <SectionCard
      title="Webhooks"
      aside={
        <Link to="/webhooks/new" className={asideLinkClass}>
          New webhook
        </Link>
      }
    >
      {webhooks.isPending || waitingForRoutines ? (
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3.5 w-56" />
        </div>
      ) : webhooks.isError && !webhooks.data ? (
        <InlineErrorRow
          message={`Couldn't load webhooks. ${errorMessage(webhooks.error)}`}
          onRetry={() => void webhooks.refetch()}
        />
      ) : items.length === 0 && !routineMatchUnavailable ? (
        <p className="m-0 text-[13px] text-subtle">
          {isAdmin ? `No webhooks send to ${bot.name}.` : `You have no webhooks for ${bot.name}.`}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {items.length > 0 && (
            <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {items.map((endpoint) => (
                <WebhookRow
                  key={endpoint.id}
                  endpoint={endpoint}
                  botName={bot.name}
                  routine={endpoint.target.type === "routine" ? botRoutinesById.get(endpoint.target.routineId) : undefined}
                />
              ))}
            </ul>
          )}
          {routineMatchUnavailable && (
            <InlineErrorRow
              message="Webhooks that run routines couldn't be matched because routines failed to load."
              onRetry={() => void routines.refetch()}
            />
          )}
        </div>
      )}
    </SectionCard>
  );
}

function WebhookRow({
  endpoint,
  botName,
  routine,
}: {
  endpoint: PublicWebhookEndpoint;
  botName: string;
  routine?: Routine;
}) {
  const targetLine =
    endpoint.target.type === "bot"
      ? `Messages ${botName} directly`
      : `Runs routine: ${routine?.name ?? endpoint.target.routineId}`;

  return (
    <li className="py-1 first:pt-0 last:pb-0">
      <Link to="/webhooks/$endpointId" params={{ endpointId: endpoint.id }} className={cardRowClass}>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-[14px] font-medium text-ink">{endpoint.name}</span>
            {!endpoint.enabled && <Pill tone="idle">paused</Pill>}
          </div>
          <span className="truncate text-[12.5px] text-subtle">{targetLine}</span>
        </div>
        <Icon.ChevronRight size={16} className="shrink-0 text-subtle" />
      </Link>
    </li>
  );
}

function NotificationsSection() {
  const toast = useToast();
  const push = useDevicePush(toast.error);

  return (
    <SectionCard
      title="Notifications"
      aside={
        <Link to="/account" className={asideLinkClass}>
          {push.others.length > 0 ? `Other channels (${push.others.length} on)` : "Other channels"}
        </Link>
      }
    >
      {push.status === "loading" ? (
        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3.5 w-64" />
          </div>
          <Skeleton className="h-4 w-7 shrink-0 rounded-full" />
        </div>
      ) : push.status === "error" ? (
        <InlineErrorRow
          message={push.reason ?? "Couldn't check your notification settings."}
          onRetry={push.retry}
        />
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[14px] font-medium text-ink">Push notifications in this browser</span>
              <span className="text-[12.5px] text-subtle">
                Alerts when any of your bots needs approval or needs you to take over.
              </span>
            </div>
            <Switch
              aria-label="Push notifications in this browser"
              checked={push.status === "on"}
              disabled={push.pending || push.status === "unsupported" || push.status === "blocked"}
              onChange={push.set}
            />
          </div>
          {(push.status === "unsupported" || push.status === "blocked") && push.reason && (
            <p className={cn("m-0 text-[12.5px]", push.status === "blocked" ? "text-busy" : "text-subtle")}>
              {push.reason}
            </p>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function MoreSection({ bot }: { bot: Bot }) {
  const capabilities = useBotCapabilities(bot.id);
  const installedCount = capabilities.data
    ? capabilities.data.skills.length + capabilities.data.mcpServers.length
    : undefined;

  return (
    <SectionCard title="More">
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
        <li className="py-1 first:pt-0 last:pb-0">
          <Link to="/memory" search={{ scope: "bot", botId: bot.id }} className={cardRowClass}>
            <Icon.Brain size={17} className="shrink-0 text-subtle" />
            <span className="min-w-0 flex-1 text-[14px] font-medium">Memory</span>
            <Icon.ChevronRight size={16} className="shrink-0 text-subtle" />
          </Link>
        </li>
        <li className="py-1 first:pt-0 last:pb-0">
          {capabilities.isError && !capabilities.data ? (
            <div className="flex flex-wrap items-center justify-between gap-3 py-1.5">
              <Link to="/marketplace" className="flex min-w-0 flex-1 items-center gap-3 text-ink hover:underline">
                <Icon.Marketplace size={17} className="shrink-0 text-subtle" />
                <span className="flex min-w-0 flex-col">
                  <span className="text-[14px] font-medium">Skills and tools</span>
                  <span className="text-[12.5px] text-danger">Couldn't load installed count.</span>
                </span>
              </Link>
              <Button size="sm" onClick={() => void capabilities.refetch()}>
                Try again
              </Button>
            </div>
          ) : (
            <Link to="/marketplace" className={cardRowClass}>
              <Icon.Marketplace size={17} className="shrink-0 text-subtle" />
              <span className="min-w-0 flex-1 text-[14px] font-medium">Skills and tools</span>
              {capabilities.isPending ? (
                <Skeleton className="h-4 w-14" />
              ) : installedCount !== undefined ? (
                <span className="shrink-0 text-[12.5px] text-subtle">
                  {installedCount === 0 ? "None" : `${installedCount} installed`}
                </span>
              ) : null}
              <Icon.ChevronRight size={16} className="shrink-0 text-subtle" />
            </Link>
          )}
        </li>
        <li className="py-1 first:pt-0 last:pb-0">
          <Link to="/chats/bots/$botId/advanced" params={{ botId: bot.id }} className={cardRowClass}>
            <Icon.Settings size={17} className="shrink-0 text-subtle" />
            <span className="min-w-0 flex-1 text-[14px] font-medium text-ink">Advanced settings</span>
            <Icon.ChevronRight size={16} className="shrink-0 text-subtle" />
          </Link>
        </li>
      </ul>
    </SectionCard>
  );
}
