/** Right panel: the bot's computer, capabilities, routines and webhooks (direct), or members (group). */
import { BotWebhooks } from "../bots/BotWebhooks.tsx";
import { BotSubtitleLine } from "./BotSubtitle.tsx";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Bot, Computer, Conversation } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { bytes, countdown, duration } from "../../lib/format.ts";
import { memoryApi, memoryQk } from "../../lib/memory.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { Button, DefinitionList, Field, Icon, Input, Pill, Skeleton, StatusPill, Tabs, UserAvatar, useToast } from "../../ui/index.ts";
import { lazyPage } from "../../app/routeLoading.ts";
import { LazyPart } from "./LazyPart.tsx";
import { describeSeconds } from "../../ui/DurationInput.tsx";
import { checkRecipients, conversationPeople, recipientProblem, useDirectory, usePeopleNames } from "./people.ts";
import { AddressErrors } from "./NewGroupDialog.tsx";
import { useBotCapabilities, useRoutines } from "./hooks.ts";
import { canOperate, holderView, inUseLabel, isRunning, SHARED_COMPUTER_NOTE } from "../computers/model.ts";
import { useConversationRefs } from "../computers/hooks.ts";
import { oneShot } from "../computers/oneShot.ts";
import { StopDialog } from "../computers/StopDialog.tsx";
import { useNow } from "../computers/time.ts";
import { describeTrigger } from "../routines/trigger.tsx";
import { formatDateTime, formatTime, isSameDay } from "../../lib/time.ts";

export type SidePanelTab = "details" | "browser";

// The Browser tab is not the one shown first, so its code (the live screen) loads when it is opened,
// or when a pointer or keyboard focus reaches the tab strip.
const ScreenView = lazyPage(() => import("../browser/ScreenView.tsx"), "ScreenView");
const preloadScreenView = (target: EventTarget) => {
  if (target instanceof Element && target.closest('[role="tab"]')) void ScreenView.preload();
};
const screenFallback = <Skeleton className="h-48 w-full" />;

export function DirectPanel({
  bot,
  computer,
  computerLoading,
  conversationId,
  activeTab,
  onTabChange,
  canTakeControl = true,
  pendingConsent,
  onClearConsent,
  defaultScreenExpanded = false,
  onScreenExpandedConsumed,
  screenExpandRequestId,
}: {
  bot: Bot;
  computer?: Computer;
  computerLoading: boolean;
  conversationId: string;
  activeTab?: SidePanelTab;
  onTabChange?: (tab: SidePanelTab) => void;
  canTakeControl?: boolean;
  pendingConsent?: { expectedOrigin?: string; expectedTargetId?: string; autoTake?: boolean };
  onClearConsent?: () => void;
  defaultScreenExpanded?: boolean;
  onScreenExpandedConsumed?: () => void;
  screenExpandRequestId?: number;
}) {
  const [localTab, setLocalTab] = useState<SidePanelTab>("details");
  const tab = activeTab ?? localTab;
  const setTab = onTabChange ?? setLocalTab;

  const detailsContent = (
    <div className="flex flex-col gap-5">
      <ComputerCard bot={bot} computer={computer} loading={computerLoading} conversationId={conversationId} />
      <BotMemoryPanel bot={bot} />
      <Capabilities botId={bot.id} />
      <BotRoutines botId={bot.id} />
      <PanelSection
        title="Webhooks"
        action={
          <div className="flex items-center gap-2.5 text-[13px]">
            <Link to="/webhooks/new" search={{ botId: bot.id }}>New</Link>
            <Link to="/webhooks">Manage</Link>
          </div>
        }
      >
        <BotWebhooks bot={bot} />
      </PanelSection>
    </div>
  );

  if (!bot.computer.enabled) {
    return <div className="flex flex-col gap-5 p-4">{detailsContent}</div>;
  }

  return (
    <div className="flex flex-col gap-4 p-4" onPointerOver={(e) => preloadScreenView(e.target)} onFocus={(e) => preloadScreenView(e.target)}>
      <Tabs<SidePanelTab>
        label="Bot panel views"
        value={tab}
        onChange={setTab}
        items={[
          { key: "details", label: "Details", panel: <div className="pt-4">{detailsContent}</div> },
          {
            key: "browser",
            label: "Browser",
            panel: (
              <div className="pt-4">
                <LazyPart what="The browser view" fallback={screenFallback}>
                  <ScreenView
                    conversationId={conversationId}
                    botId={bot.id}
                    botName={bot.name}
                    computerState={computer?.state ?? (computerLoading ? undefined : "stopped")}
                    canTakeControl={canTakeControl && !bot.archived}
                    pendingConsent={pendingConsent}
                    onClearConsent={onClearConsent}
                    defaultExpanded={defaultScreenExpanded}
                    onExpandedConsumed={onScreenExpandedConsumed}
                    expandRequestId={screenExpandRequestId}
                  />
                </LazyPart>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}

function PanelSection({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <h2 className="m-0 label-caps">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function ComputerCard({ bot, computer, loading, conversationId }: { bot: Bot; computer?: Computer; loading: boolean; conversationId: string }) {
  const state = computer?.state ?? "stopped";
  const running = isRunning({ state });
  // Only a running computer has a clock to show; a stopped card does not tick.
  const now = useNow(running);
  const toast = useToast();
  const client = useQueryClient();
  const { mayManage, isAdmin } = useViewer();
  const [stopOpen, setStopOpen] = useState(false);
  // The idle stop row falls back to the workspace default, which comes from the policy.
  const showsIdleRule = bot.computer.enabled && !loading && !(computer?.shutdownAt && running);
  const policy = useQuery({ queryKey: qk.computers.policy, queryFn: api.coordinator.policy, enabled: stopOpen || (showsIdleRule && !bot.computer.idleShutdownSeconds) });
  const done = (c: Computer) => {
    client.setQueryData(qk.computers.detail(c.id), c);
    void client.invalidateQueries({ queryKey: qk.computers.all });
  };
  const onError = (e: unknown) => toast.error(errorMessage(e));
  const start = useMutation({ ...oneShot, mutationFn: () => api.computers.start(bot.id), onSuccess: done, onError });
  const snapshot = useMutation({
    ...oneShot,
    mutationFn: (id: string) => api.computers.snapshot(id),
    onSuccess: (c) => (done(c), toast.success("Snapshot saved.")),
    onError,
  });
  const conversations = useConversationRefs(computer ? [computer] : []);

  if (!bot.computer.enabled) {
    return (
      <section className="flex flex-col gap-1 rounded-panel border border-line p-3.5">
        <span className="label-caps">Computer</span>
        <p className="m-0 text-[13px] text-subtle">
          {bot.name} has no computer. Turn one on in{" "}
          <Link to="/chats/bots/$botId/advanced" params={{ botId: bot.id }}>
            its advanced settings
          </Link>
          .
        </p>
      </section>
    );
  }
  if (loading) {
    return (
      <section aria-label="Computer" className="flex flex-col gap-3 rounded-panel border border-line p-3.5">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-16 w-full" />
      </section>
    );
  }

  const lease = computer?.leases[0];
  // Members get every holder as `in-use`; admins see the real holder.
  const leaseLabel = !lease ? "Free" : lease.holder === `chat:${conversationId}` ? "This chat" : holderView(lease.holder).kind === "In use" ? "In use" : lease.holderLabel ?? lease.holder;
  const idleSeconds = bot.computer.idleShutdownSeconds || policy.data?.idleTimeoutSeconds;
  const idleRule = idleSeconds ? `Stops after ${describeSeconds(idleSeconds)} idle` : "Stops when idle";
  const rows: [React.ReactNode, React.ReactNode][] = [
    [
      "Size",
      `${computer?.memoryMiB ?? bot.computer.memoryMiB} MiB · ${diskSize(computer?.diskMiB ?? bot.computer.diskMiB)} disk · ${cap(computer?.distro ?? bot.computer.distro)}`,
    ],
  ];
  if (running && computer?.startedAt) rows.push(["Uptime", <span className="font-mono">{duration(now - computer.startedAt)}</span>]);
  if (running) rows.push([inUseLabel(isAdmin), <span className={lease && leaseLabel !== "This chat" && leaseLabel !== "In use" ? "font-mono" : undefined}>{leaseLabel}</span>]);
  rows.push(
    computer?.shutdownAt && running
      ? ["Idle stop", <span className="font-mono">in {countdown(computer.shutdownAt - now)}</span>]
      : ["Idle stop", idleRule],
  );
  if (computer?.lastSnapshot) rows.push(["Snapshot", <span className="font-mono">{snapshotWhen(computer.lastSnapshot.at, Date.now())}</span>]);

  return (
    <section aria-label="Computer" className="flex flex-col gap-3 rounded-panel border border-line p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="label-caps">Computer</span>
          <strong className="truncate font-mono text-[15px] font-medium">{computer?.name ?? `${bot.name.toLowerCase()}'s computer`}</strong>
        </div>
        <StatusPill state={state} />
      </div>
      <DefinitionList items={rows} />
      {computer?.dirtyLocal && (
        <p className="m-0 flex items-start gap-1.5 text-[13px] text-busy" title="Booting on another host, or a cold boot, would lose these changes.">
          <Icon.Alert size={14} className="mt-0.5 shrink-0" />
          Local changes are newer than the last snapshot.
        </p>
      )}
      {computer?.error && <p className={state === "failed" ? "m-0 text-[13px] text-danger" : "m-0 text-[13px] text-busy"}>{computer.error}</p>}
      <div className="flex gap-2">
        {running && computer ? (
          <>
            <Button className="flex-1" loading={snapshot.isPending} disabled={!canOperate(computer)} onClick={() => snapshot.mutate(computer.id)}>
              Snapshot
            </Button>
            {/* Waits for the policy so the snapshot box starts as the policy says. */}
            <Button className="flex-1" variant="danger" loading={stopOpen && policy.isPending} disabled={!canOperate(computer)} onClick={() => setStopOpen(true)}>
              {state === "stopping" ? "Stopping…" : "Stop"}
            </Button>
          </>
        ) : (
          <Button className="flex-1" variant="primary" loading={start.isPending} disabled={state === "stopping" || !!bot.archived} onClick={() => start.mutate()}>
            Start
          </Button>
        )}
      </div>
      {bot.archived && !running && <p className="m-0 text-[13px] text-subtle">{bot.name} is archived. Restore it to start its computer.</p>}
      <p className="m-0 text-[12.5px] text-subtle">{SHARED_COMPUTER_NOTE}</p>
      <Link to="/computers" className="text-[13px]">
        Open computers
      </Link>
      {computer && stopOpen && !policy.isPending && (
        <StopDialog
          key={computer.id}
          computer={computer}
          // The workspace policy decides the default; the checkbox in the dialog overrides it.
          defaultSnapshot={policy.data?.snapshotOnShutdown ?? true}
          conversations={conversations}
          mayForce={mayManage(bot.createdBy)}
          open
          onClose={() => setStopOpen(false)}
        />
      )}
    </section>
  );
}

function diskSize(mib: number) {
  return mib >= 1024 ? bytes(mib * 1024 * 1024) : `${mib} MiB`;
}

function cap(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "today 3:45 PM" or "Dec 1, 3:45 PM", in the viewer's zone and time format. */
function snapshotWhen(at: number, now: number) {
  return isSameDay(at, now) ? `today ${formatTime(at)}` : formatDateTime(at);
}

function BotMemoryPanel({ bot }: { bot: Bot }) {
  const q = useQuery({
    queryKey: memoryQk.scope("bot", bot.id, "", "", true, 3),
    queryFn: ({ signal }) => memoryApi.list("bot", { botId: bot.id, query: { pinned: true, limit: 3 }, signal }),
    retry: false,
  });
  const pinned = q.data?.items ?? [];
  const total = q.data?.usage.entries ?? 0;
  return (
    <PanelSection
      title="Memory"
      action={
        <Link to="/memory" search={{ scope: "bot", botId: bot.id }} className="text-[13px]">
          Browse
        </Link>
      }
    >
      {q.isPending ? (
        <Skeleton className="h-14 w-full" />
      ) : q.error ? (
        <div className="flex items-center justify-between gap-2 text-[12.5px] text-subtle">
          <span>Couldn't load memory: {errorMessage(q.error)}</span>
          <Button size="sm" variant="ghost" onClick={() => void q.refetch()}>
            Retry
          </Button>
        </div>
      ) : pinned.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[12.5px]">
          {pinned.map((entry) => (
            <li key={entry.id} className="rounded-control border border-line bg-ground px-2.5 py-1.5">
              <div className="truncate font-medium text-ink">{entry.title}</div>
              <div className="line-clamp-2 text-[12px] text-subtle">{entry.content}</div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0 text-[12.5px] text-subtle">
          {total > 0
            ? `${total} ${total === 1 ? "entry" : "entries"} saved for ${bot.name}.`
            : `No bot memory saved for ${bot.name} yet.`}
        </p>
      )}
      <div className="flex items-center gap-3 text-[12.5px]">
        <Link to="/memory" search={{ scope: "user" }} className="text-accent hover:underline">
          My private memory
        </Link>
      </div>
    </PanelSection>
  );
}

function Capabilities({ botId }: { botId: string }) {
  const q = useBotCapabilities(botId);
  const items = q.data ? [...q.data.skills.map((s) => ({ id: s.itemId, name: s.name, kind: "Skill" })), ...q.data.mcpServers.map((m) => ({ id: m.itemId, name: m.name, kind: "MCP server" }))] : [];
  return (
    <PanelSection title="Skills & MCP" action={<Link to="/marketplace" className="text-[13px]">Add</Link>}>
      {q.isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : q.error ? (
        <p className="m-0 text-[13px] text-subtle">Couldn't load skills: {errorMessage(q.error)}</p>
      ) : items.length === 0 ? (
        <p className="m-0 text-[13px] text-subtle">No skills or MCP servers installed.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0 text-[13px]">
          {items.map((it) => (
            <li key={`${it.kind}-${it.id}`} className="flex justify-between gap-2 border-b border-line py-1.5 last:border-b-0">
              <span className="truncate">{it.name}</span>
              <span className="shrink-0 text-subtle">{it.kind}</span>
            </li>
          ))}
        </ul>
      )}
    </PanelSection>
  );
}

function BotRoutines({ botId }: { botId: string }) {
  const q = useRoutines();
  const items = (q.data?.items ?? []).filter((r) => r.botId === botId);
  return (
    <PanelSection
      title="Routines"
      action={
        <div className="flex items-center gap-2.5 text-[13px]">
          <Link to="/routines/new" search={{ botId }}>New</Link>
          <Link to="/routines">Manage</Link>
        </div>
      }
    >
      {q.isPending ? (
        <Skeleton className="h-10 w-full" />
      ) : q.error ? (
        <p className="m-0 text-[13px] text-subtle">Couldn't load routines: {errorMessage(q.error)}</p>
      ) : items.length === 0 ? (
        <p className="m-0 text-[13px] text-subtle">No routines run this bot.</p>
      ) : (
        <div className="flex flex-col gap-2.5 text-[13px]">
          {items.map((r) => (
            <div key={r.id} className="flex flex-col gap-0.5">
              <strong className="font-semibold">
                {r.name}
                {!r.enabled && <span className="font-normal text-subtle"> · paused</span>}
              </strong>
              <span className="truncate text-subtle">{describeTrigger(r)}</span>
            </div>
          ))}
        </div>
      )}
    </PanelSection>
  );
}

export function GroupPanel({
  conversation,
  bots,
  botsKnown = true,
  computersByBot,
  activeTab,
  onTabChange,
  selectedBotId: controlledBotId,
  onSelectBotId,
  canTakeControl = false,
  pendingConsent,
  onClearConsent,
  defaultScreenExpanded = false,
  onScreenExpandedConsumed,
  screenExpandRequestId,
}: {
  conversation: Conversation;
  bots: ReadonlyMap<string, Bot>;
  /** False while the bot list failed to load: a bot missing from `bots` is unknown, not deleted. */
  botsKnown?: boolean;
  computersByBot: ReadonlyMap<string, Computer>;
  activeTab?: SidePanelTab;
  onTabChange?: (tab: SidePanelTab) => void;
  selectedBotId?: string;
  onSelectBotId?: (botId: string) => void;
  canTakeControl?: boolean;
  pendingConsent?: { expectedOrigin?: string; expectedTargetId?: string; autoTake?: boolean };
  onClearConsent?: () => void;
  defaultScreenExpanded?: boolean;
  onScreenExpandedConsumed?: () => void;
  screenExpandRequestId?: number;
}) {
  const { user, mayManage } = useViewer();
  const directory = useDirectory();
  const names = usePeopleNames(conversation);
  const members = conversation.botIds.map((id) => ({ id, bot: bots.get(id) }));
  const browserBots = members
    .map((m) => m.bot)
    .filter((b): b is Bot => Boolean(b?.computer.enabled) && (b!.computer.browser?.profile !== "bot" || mayManage(b!.createdBy)));
  const [internalBotId, setInternalBotId] = useState<string | undefined>(browserBots[0]?.id);
  const selectedBotId = controlledBotId ?? internalBotId;
  const setSelectedBotId = (id: string) => {
    setInternalBotId(id);
    onSelectBotId?.(id);
  };
  const activeBrowserBot = browserBots.find((b) => b.id === selectedBotId) ?? browserBots[0];
  const [internalTab, setInternalTab] = useState<SidePanelTab>("details");
  const tab = activeTab ?? internalTab;
  const setTab = (next: SidePanelTab) => {
    setInternalTab(next);
    onTabChange?.(next);
  };
  const people = conversationPeople(conversation, user.id, directory, names);
  const unnamed = people.filter((p) => !p.name).length;
  const detailsContent = (
    <div className="flex flex-col gap-5">
      <PanelSection title={`People · ${people.length}`}>
        <ul className="m-0 flex list-none flex-col p-0" aria-label="People">
          {people
            .filter((p) => p.name)
            .map((p) => (
              <li key={p.id} className="flex items-center gap-2.5 border-b border-line py-2 last:border-b-0">
                <UserAvatar initials={initials(p.isYou ? user.name : p.name!)} />
                <span className="flex min-w-0 flex-col">
                  <strong className="truncate font-semibold">{p.name}</strong>
                  {(p.isOwner || p.email) && <span className="truncate text-[12px] text-subtle">{p.isOwner ? "Started this chat" : p.email}</span>}
                </span>
              </li>
            ))}
          {unnamed > 0 && (
            <li className="flex items-center gap-2.5 py-2">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-sunken text-subtle" aria-hidden="true">
                <Icon.User size={16} />
              </span>
              <span className="text-[13px] text-subtle">
                {unnamed === 1 ? "1 other person" : `${unnamed} other people`} in this chat
              </span>
            </li>
          )}
        </ul>
        {conversation.ownerId === user.id && <AddPeople conversationId={conversation.id} />}
      </PanelSection>
      <PanelSection title={`Bots · ${members.length}`}>
        <ul className="m-0 flex list-none flex-col p-0" aria-label="Bots">
          {members.map(({ id, bot }) => {
            const c = computersByBot.get(id);
            return (
              <li key={id} className="flex items-center gap-2.5 border-b border-line py-2 last:border-b-0">
                {bot ? <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={32} className={bot.archived ? "opacity-50" : undefined} /> : <span className="size-8 rounded-control bg-sunken" />}
                <span className="flex min-w-0 flex-1 flex-col">
                  <strong className="truncate font-semibold">{bot?.name ?? (botsKnown ? "Deleted bot" : "Bot")}</strong>
                  {bot?.archived ? (
                    <span className="truncate text-[12px] text-subtle">Archived: it doesn't answer here.</span>
                  ) : bot ? (
                    <BotSubtitleLine bot={bot} />
                  ) : (
                    !botsKnown && <span className="truncate text-[12px] text-subtle">Details couldn't be loaded.</span>
                  )}
                </span>
                {bot?.archived ? <Pill>Archived</Pill> : bot?.computer.enabled && <StatusPill state={c?.state ?? "stopped"} />}
              </li>
            );
          })}
        </ul>
      </PanelSection>
      <PanelSection title="Group rules">
        <dl className="m-0 grid grid-cols-[1fr_auto] gap-x-3 gap-y-2 text-[13px] [&_dd]:text-right [&_dd]:whitespace-nowrap">
          <dt className="text-subtle">Bot turns per message</dt>
          <dd className="m-0 font-mono">{conversation.maxBotTurns}</dd>
          <dt className="text-subtle">Bots reply when</dt>
          <dd className="m-0">@mention or auto</dd>
          <dt className="text-subtle">Side DMs between bots</dt>
          <dd className="m-0">Shown as links</dd>
        </dl>
      </PanelSection>
      {conversation.ownerId && conversation.ownerId !== user.id && conversation.memberIds.includes(user.id) && <LeaveGroup conversationId={conversation.id} />}
    </div>
  );

  if (!activeBrowserBot) {
    return <div className="p-4">{detailsContent}</div>;
  }

  return (
    <div className="flex flex-col gap-4 p-4" onPointerOver={(e) => preloadScreenView(e.target)} onFocus={(e) => preloadScreenView(e.target)}>
      <Tabs<SidePanelTab>
        label="Group panel views"
        value={tab}
        onChange={setTab}
        items={[
          { key: "details", label: "Details", panel: <div className="pt-4">{detailsContent}</div> },
          {
            key: "browser",
            label: "Browser",
            panel: (
              <div className="flex flex-col gap-3 pt-4">
                {browserBots.length > 1 && (
                  <label className="flex items-center gap-2 text-[12.5px] text-subtle">
                    <span>Bot</span>
                    <select
                      aria-label="Select bot browser"
                      value={activeBrowserBot.id}
                      onChange={(e) => setSelectedBotId(e.target.value)}
                      className="rounded-control border border-line bg-surface px-2 py-1 text-[12.5px] text-ink"
                    >
                      {browserBots.map((b) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </select>
                  </label>
                )}
                <LazyPart what="The browser view" fallback={screenFallback}>
                  <ScreenView
                    key={activeBrowserBot.id}
                    conversationId={conversation.id}
                    groupChat
                    botId={activeBrowserBot.id}
                    botName={activeBrowserBot.name}
                    computerState={computersByBot.get(activeBrowserBot.id)?.state}
                    canTakeControl={canTakeControl && !activeBrowserBot.archived}
                    pendingConsent={pendingConsent}
                    onClearConsent={onClearConsent}
                    defaultExpanded={defaultScreenExpanded}
                    onExpandedConsumed={onScreenExpandedConsumed}
                    expandRequestId={screenExpandRequestId}
                  />
                </LazyPart>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}

/**
 * A member who did not start the group leaves it. The group goes on for everyone else. A Leave confirmed offline is
 * taken back by Cancel, closing the panel or going to another page (see lib/takeBack.ts).
 */
export function LeaveGroup({ conversationId }: { conversationId: string }) {
  const client = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const leave = useDiscardableMutation({
    mutationFn: (_: void) => api.conversations.leave(conversationId),
    onSuccess: () => {
      client.removeQueries({ queryKey: qk.conversations.detail(conversationId) });
      client.removeQueries({ queryKey: qk.conversations.messages(conversationId) });
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      toast.success("You left the group.");
      if (guard.shown.current) void navigate({ to: "/chats" });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const guard = useTakeBack(confirming, [leave], () => setConfirming(false));
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
      {confirming ? (
        <>
          <span className="text-[13px]">You stop seeing this chat. Only the person who started it can add you again.</span>
          <Button variant="danger" size="sm" loading={leave.isPending} onClick={() => guard.once(() => leave.mutate())}>
            Leave
          </Button>
          <Button variant="ghost" size="sm" disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          {leave.isPaused && (
            <p role="status" className="m-0 basis-full text-[13px] text-subtle">
              You're offline. You will leave the group when you're back online. Cancel to stay in it.
            </p>
          )}
        </>
      ) : (
        <Button variant="danger" size="sm" onClick={() => setConfirming(true)}>
          Leave group
        </Button>
      )}
    </div>
  );
}

/**
 * The group's owner adds people by email; unknown addresses come back named.
 * `addMemberEmails` adds them to the member list as the server has it when saving (PROTOCOL.md), so the
 * request carries only the new addresses: a member who leaves, or someone added in another tab, meanwhile
 * stays that way. The list read just before saving only tells the message which addresses were new.
 */
function AddPeople({ conversationId }: { conversationId: string }) {
  const client = useQueryClient();
  const toast = useToast();
  const { user } = useViewer();
  const [text, setText] = useState("");
  // A problem shows once the field is left or Add is pressed, not while the first address is still being typed.
  const [checkShown, setCheckShown] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  // What was in the field when Add was pressed: text typed while saving is not cleared afterwards.
  const submitted = useRef("");
  const add = useMutation({
    mutationFn: async (memberEmails: string[]) => {
      const before = await api.conversations.get(conversationId);
      const conversation = await api.conversations.update(conversationId, { addMemberEmails: memberEmails });
      const added = conversation.memberIds.filter((id) => !before.memberIds.includes(id)).length;
      // Someone else's addition saved in between would count too; never claim more than were asked for.
      return { conversation, added: Math.min(added, memberEmails.length) };
    },
    onSuccess: ({ conversation: c, added }, emails) => {
      client.setQueryData(qk.conversations.detail(c.id), c);
      void client.invalidateQueries({ queryKey: qk.conversations.people(c.id) });
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      setText((now) => (now === submitted.current ? "" : now));
      setCheckShown(false);
      toast.success(addedMessage(emails, added));
    },
  });
  // Checked with the server's own rule, so nothing typed is dropped unnamed or refused by the server.
  const recipients = checkRecipients(text);
  const problem = recipientProblem(recipients);
  // The owner is in the chat already; sending their own address would add no one.
  const own = user.email.toLowerCase();
  const emails = recipients.emails.filter((email) => email !== own);
  const onlySelf = !problem && recipients.emails.length > 0 && emails.length === 0;
  const empty = recipients.emails.length === 0 && recipients.invalid.length === 0;
  return (
    <form
      className="mt-2 flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem) {
          setCheckShown(true);
          field.current?.focus();
          return;
        }
        // One save at a time: the field, its error and the message belong to that save.
        if (emails.length && !add.isPending) {
          submitted.current = text;
          add.mutate(emails);
        }
      }}
    >
      <Field label="Add people by email" error={checkShown ? problem : undefined}>
        {({ id, describedBy, invalid }) => (
          <div className="flex gap-2">
            <Input
              ref={field}
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              type="text"
              inputMode="email"
              autoComplete="off"
              placeholder="sam@example.com"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                // Clears an old error; never detaches a save still running.
                if (add.isError) add.reset();
              }}
              onBlur={() => setCheckShown(true)}
            />
            <Button type="submit" disabled={empty || onlySelf} loading={add.isPending}>
              Add
            </Button>
          </div>
        )}
      </Field>
      {onlySelf && <p className="m-0 text-[13px] text-subtle">You started this chat, so you're already in it.</p>}
      {add.error && <AddressErrors error={add.error} emails={add.variables ?? []} />}
    </form>
  );
}

function addedMessage(emails: string[], added: number): string {
  if (added === 0) return emails.length === 1 ? `${emails[0]} is already in this chat.` : "Everyone you listed is already in this chat.";
  if (emails.length === 1) return `Added ${emails[0]}.`;
  const people = added === 1 ? "1 person" : `${added} people`;
  return added < emails.length ? `Added ${people}. The rest were already in this chat.` : `Added ${people}.`;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts[parts.length - 1]![0] ?? "") : "")).toUpperCase() || "?";
}
