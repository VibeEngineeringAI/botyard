import { WorkspacePanel } from "./WorkspacePanel.tsx";
import { lazyPage } from "../../app/routeLoading.ts";
import { LazyPart } from "./LazyPart.tsx";
import { MobileWorkspaceTitle, type Activity } from "./ComputerWorkspace.tsx";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useMutation, usePrefetchInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Bot, Computer, Conversation } from "@botyard/core";
import { mayMessage } from "@botyard/core/rules";
import { api, errorMessage, ApiError } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { subscribeEvents } from "../../lib/events.ts";
import { canOperate, humanSpan, isRunning } from "../computers/model.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useNow } from "../computers/time.ts";
import {
  Button,
  Drawer,
  EmptyState,
  ErrorState,
  GroupAvatar,
  Icon,
  IconButton,
  ListSkeleton,
  Menu,
  Pill,
  Skeleton,
  StatusDot,
  StatusPill,
  useToast,
} from "../../ui/index.ts";
import { browserApi } from "../browser/api.ts";
import { useControlLease } from "../browser/useControlLease.ts";
import { screenQueryKey, useScreenSession } from "../browser/useScreenSession.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { archivedDivider, hasSavedFiles } from "../bots/archive.tsx";
import { ArchivedBar, ArchivedGroupBar, DeletedGroupBar, groupClosedByDeletion } from "./ArchivedBar.tsx";
import { CheckpointMarker, latestCheckpointOptions, markerPlacement, UnavailableCheckpointMarker, useCompactNow, useLatestCheckpoint, usePinMessage } from "./checkpoints.tsx";
import { botSubtitle } from "./modelInfo.ts";
import { conversationPeople, namesMissing, peopleLabel, personLabel, useDirectory, usePeopleNames } from "./people.ts";
import { ChoiceContext, choiceAnswers, choicesIn, type ChoiceState } from "./choices.tsx";
import { Composer, type ComposerSend } from "./Composer.tsx";
import { parseMemorySlashCommand, unescapeMemorySlashCommand } from "../memory/logic.ts";
import { messageHistoryOptions, useBots, useComputersByBot, useConversation } from "./hooks.ts";
import { handoffResultOf, MessageView, Thinking } from "./MessageView.tsx";
import { DirectPanel, GroupPanel, type SidePanelTab } from "./SidePanel.tsx";
import { TakeoverActionContext } from "./TakeoverCard.tsx";
import { pendingLabel, streamingRowId, type PendingMessage } from "./steer.ts";
import { TurnAnnouncements } from "./TurnAnnouncements.tsx";
import { ThreadScroller } from "./Thread.tsx";
import { resolveAuthor, type ChatMessage } from "./types.ts";
import { useMarkRead } from "./useMarkRead.ts";
import { useConversationChat } from "./useConversationChat.ts";
import { KickoffFailed, lastFailedReply, notStartedYet, type KickoffFailure } from "./kickoff.tsx";
import { RetryMessageContext } from "./unavailable.tsx";
import { FocusHandoffContext, useFocusHandoff } from "./focusHandoff.ts";
import { useVoiceCall } from "../voice/useVoiceCall.ts";
import { VoiceCallButton } from "../voice/VoiceCallButton.tsx";

// The call panel (and what it pulls in) loads only when someone opens a call.
const LivePreview = lazyPage(() => import("../browser/LivePreview.tsx"), "LivePreview");
const VoiceCallPanel = lazy(() => import("../voice/VoiceCallPanel.tsx").then((m) => ({ default: m.VoiceCallPanel })));

/** A function whose identity never changes but which always runs the latest `fn`, for props of memoized children. */
function useLatest<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

export function ThreadPage() {
  const { conversationId } = useParams({ from: "/chats/$conversationId" });
  const conversation = useConversation(conversationId);
  const bots = useBots();
  // The thread needs the bots and the conversation before it can show anything; ask for its
  // messages and newest summary alongside them rather than after. The server checks each request
  // the same way, and the thread's own queries pick these up (or retry them) when it mounts.
  usePrefetchInfiniteQuery(messageHistoryOptions(conversationId));
  // On a cold load the conversation isn't known yet, so its newest summary is asked for alongside it.
  // A conversation already in the cache says whether it has one, and one without isn't asked for.
  const client = useQueryClient();
  const knownWithoutCheckpoint = conversation.data !== undefined && !conversation.data.latestCheckpointId;
  useEffect(() => {
    if (!knownWithoutCheckpoint) void client.prefetchQuery(latestCheckpointOptions(conversationId));
  }, [client, conversationId, knownWithoutCheckpoint]);

  if (conversation.isPending || bots.isPending) return <ThreadSkeleton />;
  if (conversation.error || !conversation.data) {
    const notFound = conversation.error instanceof ApiError && conversation.error.isNotFound;
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <MobileBackBar />
        <div className="flex flex-1 items-center justify-center">
          <ErrorState
            title={notFound ? "Chat not found" : "Couldn't open this chat"}
            message={errorMessage(conversation.error)}
            onRetry={() => void conversation.refetch()}
          />
        </div>
      </main>
    );
  }
  // Without the bot list, a missing bot is unknown, not deleted: the chat stays open and offers a retry.
  // A failed refresh keeps the last answer, so a deletion already confirmed stays confirmed.
  const botsLookup: BotsLookup = { known: bots.data !== undefined, failed: bots.isError, retry: () => void bots.refetch() };
  return <Thread key={conversationId} conversation={conversation.data} confirmed={!conversation.isPlaceholderData} bots={bots.byId} botsLookup={botsLookup} />;
}

/** The new bot's first message: `replies` counts the bot's replies when it was asked, so a new one ends `starting`. */
type KickoffState = { state: "idle" } | { state: "starting"; replies: number } | { state: "failed"; error: unknown };

/** Whether the bot list ever answered; only then is a bot missing from it deleted. */
export interface BotsLookup {
  known: boolean;
  failed: boolean;
  retry: () => void;
}

/**
 * Says which details couldn't be loaded, with a retry. The chat itself stays
 * usable: nothing missing is called deleted or gone until a lookup answers.
 */
function LookupNotice({ failed, canPost, onRetry }: { failed: string[]; canPost: boolean; onRetry: () => void }) {
  if (failed.length === 0) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2.5 border-b border-line bg-surface px-4 py-2 text-[13px] shell:px-6">
      <Icon.Alert size={16} className="text-danger" />
      <span className="flex-1">Couldn't load {failed.join(" or ")}.{canPost && " You can keep chatting."}</span>
      <Button size="sm" icon={<Icon.Retry size={14} />} onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function MobileBackBar() {
  return (
    <div className="flex h-14 items-center border-b border-line bg-surface px-1 shell:hidden">
      <BackLink />
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/chats" aria-label="Back to chats" className="flex size-11 shrink-0 items-center justify-center rounded-control text-ink hover:bg-sunken shell:hidden">
      <Icon.Back size={20} />
    </Link>
  );
}

function ThreadSkeleton() {
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground" aria-busy="true">
      <div className="flex h-14 items-center gap-3 border-b border-line bg-surface px-6">
        <Skeleton className="size-8" />
        <Skeleton className="h-4 w-32" />
      </div>
      <ListSkeleton rows={5} label="Loading chat" />
    </main>
  );
}

/** `confirmed`: false while `conversation` is still its inbox row and the server has not answered for it yet. */
function Thread({
  conversation,
  confirmed,
  bots,
  botsLookup,
}: {
  conversation: Conversation;
  confirmed: boolean;
  bots: ReadonlyMap<string, Bot>;
  botsLookup: BotsLookup;
}) {
  const wide = useMediaQuery(BREAKPOINTS.wide);
  const shell = useMediaQuery(BREAKPOINTS.shell);
  const navigate = useNavigate();
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<SidePanelTab>("details");
  const [selectedBrowserBotId, setSelectedBrowserBotId] = useState<string | undefined>(undefined);
  const [autoExpandScreen, setAutoExpandScreen] = useState(false);
  const [screenExpandRequestId, setScreenExpandRequestId] = useState(0);
  const [pendingConsent, setPendingConsent] = useState<{ expectedOrigin?: string; expectedTargetId?: string; autoTake?: boolean } | undefined>(undefined);
  const computers = useComputersByBot();
  const computersPending = computers.isPending;
  const { chat, historyQuery, messages, pending, working, answering, assumed, busy, liveFinished, error, send, retry, stop, retrySend, discardSend, respondToApproval } = useConversationChat(conversation.id);
  // Not before the server has answered for the conversation: it may since have been closed to this person.
  // A failed older page leaves the newest messages on screen: they still count as read.
  useMarkRead(conversation.id, confirmed && (historyQuery.isSuccess || historyQuery.isFetchNextPageError));
  const handFocus = useFocusHandoff();
  const historyError = useRef<HTMLDivElement>(null);
  /**
   * The error's "Try again" goes away once the page loads. Focus then moves to the newest message
   * of what loaded, just above the oldest one already shown, so reading carries on from there.
   */
  const retryHistory = () => {
    const from = document.activeElement;
    if (from instanceof HTMLElement && historyError.current?.contains(from)) {
      const boundary = historyQuery.history[0]?.id;
      handFocus(from, () => {
        const rows = [...document.querySelectorAll<HTMLElement>("[data-message-id]")];
        const at = boundary ? rows.findIndex((row) => row.dataset.messageId === boundary) : -1;
        return at > 0 ? rows[at - 1]! : at === 0 ? rows[0]! : (rows[rows.length - 1] ?? null);
      });
    }
    historyQuery.retry();
  };
  const latestCheckpoint = useLatestCheckpoint(conversation.id, !!conversation.latestCheckpointId);
  const { mutate: togglePin } = usePinMessage(conversation.id);
  const storedIds = useMemo(() => new Set(historyQuery.history.map((m) => m.id)), [historyQuery.history]);
  const client = useQueryClient();
  const [returningScreen, setReturningScreen] = useState(false);
  const { user: me, isAdmin, mayManage } = useViewer();
  const toast = useToast();
  const names = usePeopleNames(conversation);
  // The user list only names people the people route does not: authors in old shared direct chats, and former members.
  const directory = useDirectory(
    namesMissing(
      [...messages, ...pending.map((p) => p.message)].flatMap((m) => [m.metadata?.userId, m.metadata?.voiceReportedBy]),
      me.id,
      names,
      conversation.kind === "group",
    ),
  );
  /** Another person's name for their messages in a group; undefined for yours. */
  const personName = (m: ChatMessage) => {
    const id = m.metadata?.userId;
    if (!id || id === me.id) return undefined;
    return personLabel(id, names, directory);
  };
  /** Group chats: another person's name when they submitted a bot's live voice transcript. */
  const voiceReporterName = (m: ChatMessage) => {
    if (!isGroup) return undefined;
    const id = m.metadata?.voiceReportedBy;
    if (!id || id === me.id) return undefined;
    return personLabel(id, names, directory);
  };

  const isGroup = conversation.kind === "group";
  const readOnly = conversation.kind === "bot-dm" || conversation.kind === "run";
  const members = useMemo(() => conversation.botIds.map((id) => bots.get(id)).filter((b): b is Bot => !!b), [conversation.botIds, bots]);
  const directBot = conversation.kind === "direct" ? members[0] : undefined;
  // An archived bot answers nobody: no composer in its direct chat, and no @mention in a group.
  const archivedBot = directBot?.archived ? directBot : undefined;
  const deletedBot = botsLookup.known && conversation.kind === "direct" && !directBot;
  // A group one of whose bots was deleted is read-only, for the bots left in it too.
  const closedGroup = botsLookup.known && groupClosedByDeletion(conversation, bots);
  // In a direct chat, @Name asks this chat's bot to bring in another bot it may message
  // (`mayMessage` is false when either bot is archived).
  const mentionable = useMemo(
    () => (isGroup ? (closedGroup ? [] : members.filter((b) => !b.archived)) : directBot ? [...bots.values()].filter((b) => mayMessage(directBot, b)) : []),
    [isGroup, closedGroup, members, directBot, bots],
  );
  // A group goes on while any of its bots can answer; with all of them archived or deleted, nobody can.
  const groupArchived = isGroup && botsLookup.known && !closedGroup && mentionable.length === 0;
  const knownBots = useMemo(() => [...bots.values()], [bots]);
  const mentionNames = useMemo(() => [...new Set([...members, ...mentionable].map((b) => b.name))], [members, mentionable]);
  const directComputer = directBot ? computers.byBot.get(directBot.id) : undefined;
  const voiceBots = useMemo(
    () => (directBot && !directBot.archived ? [directBot] : isGroup ? members.filter((b) => !b.archived) : []),
    [directBot, isGroup, members],
  );
  const voiceEligible = !readOnly && !archivedBot && !closedGroup && !groupArchived && !deletedBot && voiceBots.length > 0;
  const [voicePanelOpen, setVoicePanelOpen] = useState(false);
  const [voiceBotId, setVoiceBotId] = useState("");
  const activeVoiceBotId = voiceBots.some((b) => b.id === voiceBotId) ? voiceBotId : (voiceBots[0]?.id ?? "");
  const voice = useVoiceCall({
    conversationId: conversation.id,
    botId: activeVoiceBotId || undefined,
    enabled: voiceEligible,
  });
  // Direct chats start a live call in 1 tap (Grok-style); tapping again while open ends the call.
  const handleVoiceTrigger = useLatest(() => {
    if (voice.active) {
      if (voicePanelOpen) {
        void voice.endCall();
        setVoicePanelOpen(false);
      } else {
        setVoicePanelOpen(true);
      }
      return;
    }
    if (!isGroup && voiceBots.length === 1) {
      if (voicePanelOpen) {
        voice.clearError();
        setVoicePanelOpen(false);
        return;
      }
      setVoicePanelOpen(true);
      if (voice.status?.available !== false && activeVoiceBotId) {
        void voice.startCall({ botId: activeVoiceBotId });
      }
      return;
    }
    setVoicePanelOpen((open) => !open);
  });
  const activeSessionBotId = voice.session?.botId;
  const activeSessionBotEligible = !activeSessionBotId || voiceBots.some((b) => b.id === activeSessionBotId);
  useEffect(() => {
    if (voice.active && (!voiceEligible || !activeSessionBotEligible)) {
      void voice.endCall();
      setVoicePanelOpen(false);
      toast.show("Voice call ended because this bot is no longer available.");
    }
  }, [activeSessionBotEligible, toast, voice.active, voice.endCall, voiceEligible]);
  // `||`: a direct chat nobody named is stored with an empty title.
  const title = isGroup ? conversation.title || "Group chat" : directBot?.name || conversation.title || "Chat";
  const groupBrowserBots = useMemo(
    () => (isGroup
      ? members.filter((b) => !b.archived && b.computer.enabled && (b.computer.browser?.profile !== "bot" || mayManage(b.createdBy)))
      : []),
    [isGroup, mayManage, members],
  );
  const activeScreenBot = directBot && !directBot.archived && directBot.computer.enabled
    ? directBot
    : groupBrowserBots.find((b) => b.id === selectedBrowserBotId) ?? groupBrowserBots[0];
  const activeScreenComputer = activeScreenBot ? computers.byBot.get(activeScreenBot.id) : undefined;
  const screenQuery = useScreenSession(conversation.id, {
    botId: activeScreenBot?.id,
    enabled: Boolean(activeScreenBot && activeScreenComputer && isRunning(activeScreenComputer)),
  });
  const screenSession = screenQuery.data ?? null;
  const isControllingScreen = Boolean(screenSession?.mode === "human-control" && screenSession.controller?.userId === me.id);
  const screenViewMounted = Boolean(activeScreenBot && (isGroup || (activeScreenComputer && canOperate(activeScreenComputer))) && panelTab === "browser" && (wide || panelOpen));
  // Subscribe to group screen.changed events to highlight whichever bot opened a browser,
  // but NEVER switch away while the viewer is controlling a browser or already viewing the Browser tab.
  useEffect(() => {
    if (!isGroup || groupBrowserBots.length === 0) return;
    return subscribeEvents((event) => {
      if (event.type !== "screen.changed" || event.conversationId !== conversation.id) return;
      if (event.mode === "idle" || isControllingScreen || screenViewMounted) return;
      const match = groupBrowserBots.find((b) => computers.byBot.get(b.id)?.id === event.computerId);
      if (match) setSelectedBrowserBotId(match.id);
    });
  }, [computers.byBot, conversation.id, groupBrowserBots, isControllingScreen, isGroup, screenViewMounted]);
  const hasActiveScreen = Boolean(
    activeScreenBot
      && activeScreenComputer
      && isRunning(activeScreenComputer)
      && (screenSession?.mode === "bot-active" || screenSession?.mode === "human-control" || Boolean(screenSession?.url)),
  );
  // Keep heartbeats running at the thread level whenever a controlled ScreenView is not currently mounted
  // (mobile drawer closed, or Details tab selected on mobile or desktop).
  useControlLease(conversation.id, {
    botId: activeScreenBot?.id,
    active: isControllingScreen && !screenViewMounted,
  });
  const openBrowserScreen = useCallback(
    (botId?: string, expandOnPhone = true) => {
      if (botId) setSelectedBrowserBotId(botId);
      setPanelTab("browser");
      setPanelOpen(true);
      if (expandOnPhone && !shell) {
        setAutoExpandScreen(true);
        setScreenExpandRequestId((n) => n + 1);
      } else {
        setAutoExpandScreen(false);
      }
    },
    [shell],
  );
  const handleReleaseScreen = useCallback(async () => {
    if (!activeScreenBot || returningScreen) return;
    setReturningScreen(true);
    try {
      const next = await browserApi.control(conversation.id, {
        action: "return",
        continue: false,
        botId: activeScreenBot.id,
      });
      client.setQueryData(screenQueryKey(conversation.id, activeScreenBot.id), next);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setReturningScreen(false);
    }
  }, [activeScreenBot, client, conversation.id, returningScreen, toast]);
  const canTakeControl = !readOnly && !archivedBot && !closedGroup && !groupArchived && (
    directBot
      ? (!directBot.computer.browser || directBot.computer.browser.profile !== "bot" || mayManage(directBot.createdBy))
      : groupBrowserBots.length > 0
  );
  const takeoverAction = useMemo(
    () => ({
      canTakeControl,
      openBrowserTakeover: (binding: { expectedOrigin?: string; expectedTargetId?: string; botId?: string }) => {
        // In a group chat, never bind another bot's consent if the requested bot isn't controllable by this viewer.
        if (isGroup && binding.botId && !groupBrowserBots.some((b) => b.id === binding.botId)) {
          toast.error("You don't have permission to control that bot's browser.");
          return;
        }
        setPendingConsent({
          expectedOrigin: binding.expectedOrigin,
          expectedTargetId: binding.expectedTargetId,
          autoTake: true,
        });
        openBrowserScreen(binding.botId, true);
      },
      openBrowserScreen: (botId?: string) => openBrowserScreen(botId, true),
    }),
    [canTakeControl, groupBrowserBots, isGroup, openBrowserScreen, toast],
  );
  const clearAutoExpand = useCallback(() => setAutoExpandScreen(false), []);
  const clearConsent = useCallback(() => setPendingConsent(undefined), []);
  // Built once per change of what it shows: the thread re-renders for every streamed chunk, and the panel
  // (with a live browser screen in it) has nothing to redraw then. The same element is a bail-out for React.
  const selectedScreenBotId = activeScreenBot?.id;
  const activity: Activity | undefined = isControllingScreen ? "controlling"
    : conversation.awaitingApproval ? "waiting"
    : hasActiveScreen && screenSession?.mode === "bot-active" ? "browsing"
    : chat.status === "streaming" && messages.at(-1)?.parts.at(-1)?.type === "text" ? "typing"
    : answering ? "working" : undefined;
  const panel = useMemo(
    () =>
      directBot ? (
        <DirectPanel
          bot={directBot}
          mobile={!shell}
          computer={directComputer}
          computerLoading={computersPending}
          activity={activity}
          conversationId={conversation.id}
          activeTab={panelTab}
          onTabChange={setPanelTab}
          canTakeControl={canTakeControl}
          pendingConsent={pendingConsent}
          onClearConsent={clearConsent}
          defaultScreenExpanded={autoExpandScreen}
          onScreenExpandedConsumed={clearAutoExpand}
          screenExpandRequestId={screenExpandRequestId}
        />
      ) : isGroup ? (
        <GroupPanel
          conversation={conversation}
          bots={bots}
          botsKnown={botsLookup.known}
          computersByBot={computers.byBot}
          activeTab={panelTab}
          onTabChange={setPanelTab}
          selectedBotId={selectedScreenBotId}
          onSelectBotId={setSelectedBrowserBotId}
          canTakeControl={canTakeControl}
          pendingConsent={pendingConsent}
          onClearConsent={clearConsent}
          defaultScreenExpanded={autoExpandScreen}
          onScreenExpandedConsumed={clearAutoExpand}
          screenExpandRequestId={screenExpandRequestId}
        />
      ) : null,
    [directBot, directComputer, computersPending, activity, conversation, panelTab, canTakeControl, pendingConsent, clearConsent, autoExpandScreen, clearAutoExpand, screenExpandRequestId, isGroup, bots, botsLookup.known, computers.byBot, selectedScreenBotId, shell],
  );

  const lastLive = chat.messages[chat.messages.length - 1];
  // An answer the person steered is shown in stretches; the last one is the part still streaming.
  const streamingId = streamingRowId(messages, chat.status === "streaming" && lastLive?.role === "assistant" ? lastLive.id : undefined);
  const contentKey = `${messages.length}:${working.size}:${assumed}:${chat.status}:${pending.map((p) => p.state).join()}`;
  // Who is answering now: the bot of the streaming answer, and bots working on the server.
  const streamingBotId = busy ? (lastLive?.role === "assistant" ? lastLive.metadata?.botId : undefined) ?? directBot?.id : undefined;
  const answeringBots = useMemo(
    () => (answering ? [...new Set([...(streamingBotId ? [streamingBotId] : []), ...working])].map((id) => bots.get(id)).filter((b): b is Bot => !!b) : []),
    [answering, streamingBotId, working, bots],
  );

  const composerAnswering = useMemo(
    () => (answeringBots.length ? answeringBots : answering && directBot ? [directBot] : undefined),
    [answeringBots, answering, directBot],
  );
  const directBotId = directBot?.id;
  const onComposerSend = useCallback(
    (msg: ComposerSend) => {
      if (!msg.files?.length) {
        const unescaped = unescapeMemorySlashCommand(msg.text);
        if (unescaped !== null) {
          send({ ...msg, text: unescaped });
          return;
        }
        const memCmd = parseMemorySlashCommand(msg.text, directBotId);
        if (memCmd) {
          void navigate({ to: "/memory", search: memCmd });
          return;
        }
      }
      send(msg);
    },
    [send, directBotId, navigate],
  );
  const onComposerStop = useCallback(() => void stop(), [stop]);
  const openPanel = useCallback(() => {
    setAutoExpandScreen(false);
    setPanelOpen(true);
  }, []);
  const liveScreen = useMemo(
    () => (hasActiveScreen && !wide ? { controlling: isControllingScreen, onOpen: () => openBrowserScreen(selectedScreenBotId, true) } : undefined),
    [hasActiveScreen, wide, isControllingScreen, openBrowserScreen, selectedScreenBotId],
  );
  const voiceAvailable = voice.status?.available;
  const voiceReason = voice.status?.reason;
  const headerVoiceControl = useMemo(
    () =>
      voiceEligible ? (
        <VoiceCallButton
          callState={voice.callState}
          panelOpen={voicePanelOpen}
          available={voiceAvailable}
          unavailableReason={voiceReason}
          onClick={handleVoiceTrigger}
        />
      ) : undefined,
    [voiceEligible, voice.callState, voicePanelOpen, voiceAvailable, voiceReason, handleVoiceTrigger],
  );
  const voiceActive = voice.active;
  const composerVoiceControl = useMemo(
    () =>
      voiceEligible ? (
        <button
          type="button"
          aria-label={voiceActive ? "End voice call" : "Talk by voice"}
          aria-pressed={voiceActive || voicePanelOpen}
          title={voiceActive ? "End voice call" : voiceAvailable === false ? (voiceReason ?? "Voice calls aren't available") : "Talk by voice"}
          onClick={handleVoiceTrigger}
          className={cn(
            "hidden size-9 shrink-0 cursor-pointer items-center justify-center rounded-full border p-0 transition-colors touch-target shell:inline-flex",
            voiceActive
              ? "border-danger bg-danger text-white hover:opacity-90"
              : "border-transparent bg-transparent text-subtle hover:bg-sunken hover:text-ink",
            !voiceActive && voiceAvailable === false && "opacity-60",
          )}
        >
          {voiceActive ? <Icon.PhoneOff size={16} /> : <Icon.Mic size={17} />}
        </button>
      ) : undefined,
    [voiceEligible, voiceActive, voicePanelOpen, voiceAvailable, voiceReason, handleVoiceTrigger],
  );

  const rows = buildRows(messages, conversation, bots, directBot?.id);
  const checkpoint = latestCheckpoint.data ?? undefined;
  // A failed read is not "never summarised" when the conversation points at a checkpoint.
  const checkpointUnavailable = !checkpoint && latestCheckpoint.isError && !!conversation.latestCheckpointId;
  const marker = checkpointUnavailable ? { atTop: true } : markerPlacement(checkpoint, messages.map((m) => m.id));
  const markerView = checkpoint ? (
    <CheckpointMarker conversationId={conversation.id} checkpoint={checkpoint} />
  ) : checkpointUnavailable ? (
    <UnavailableCheckpointMarker onRetry={() => void latestCheckpoint.refetch()} retrying={latestCheckpoint.isFetching} />
  ) : null;
  // Outstanding handoffs already explain what the running turn is waiting for.
  const handoffs = new Map<string, string>();
  if (answering) {
    for (const message of messages) {
      const result = message.role === "system" && handoffResultOf(message.parts);
      if (result && result.state === "asking") handoffs.set(message.id, bots.get(result.botId)?.name ?? "another bot");
    }
  }
  const askedNames = [...new Set(handoffs.values())];
  const workingLabel = askedNames.length ? `Asking ${askedNames.join(", ")}`
    : answeringBots.length > 1 ? `${answeringBots.map((bot) => bot.name).join(", ")} are working`
    : undefined;

  // A question with answers to pick stays open only while it is the newest thing in an idle chat.
  const lastMessage = messages[messages.length - 1];
  // An archived bot's question can't be answered: no one can message it.
  const lastAuthor = lastMessage ? resolveAuthor(lastMessage, bots, directBot?.id) : undefined;
  const lastAuthorArchived = lastAuthor?.type === "bot" && !!lastAuthor.bot?.archived;
  const offered = !answering && !readOnly && !archivedBot && !closedGroup && !groupArchived && !lastAuthorArchived && lastMessage ? choicesIn(lastMessage) : null;
  const approvalOpen = !answering && !!lastMessage?.parts.some((p) => (p as { state?: string }).state === "approval-requested");
  const pendingNote = (p: PendingMessage) =>
    pendingLabel(p, { group: isGroup, answering: answeringBots, botName: directBot?.name, nameOf: (id) => bots.get(id)?.name, approvalOpen });
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const priorAnswers = useRef<Map<string, string> | undefined>(undefined);
  const answers = useMemo(() => choiceAnswers(messages, priorAnswers.current), [messages]);
  useEffect(() => { priorAnswers.current = answers; }, [answers]);
  const choiceState = useMemo<ChoiceState>(
    () => ({
      activeToolCallId: offered?.toolCallId,
      highlighted,
      answers,
      choose: (label) => send({ text: label, mentions: [] }),
    }),
    [offered?.toolCallId, highlighted, answers, send],
  );

  // A bot that was just created speaks first: opening its empty chat starts it asking what it is for.
  // If that fails, the chat says why and offers to try again (kickoff.tsx).
  const inSetup = directBot?.setup?.state === "pending" && !archivedBot && mayManage(directBot.createdBy);
  const kickedOff = useRef(false);
  const [kickoff, setKickoff] = useState<KickoffState>({ state: "idle" });
  const starting = kickoff.state === "starting";
  const unstarted = inSetup && !historyQuery.isPending && !historyQuery.error && pending.length === 0 && notStartedYet(messages);
  const failedReply = unstarted ? lastFailedReply(messages) : undefined;
  const replies = messages.filter((m) => m.role === "assistant").length;
  const repliesRef = useRef(replies);
  repliesRef.current = replies;
  const startKickoff = useCallback(() => {
    kickedOff.current = true;
    setKickoff({ state: "starting", replies: repliesRef.current });
    api.conversations
      .kickoff(conversation.id)
      .then(({ started }) => {
        if (!started) setKickoff({ state: "idle" });
      })
      .catch((error: unknown) => setKickoff({ state: "failed", error }));
  }, [conversation.id]);
  // Once per visit, and not over a failed reply: that waits for the person to try again.
  useEffect(() => {
    if (!unstarted || failedReply || answering || kickedOff.current) return;
    startKickoff();
  }, [unstarted, failedReply, answering, startKickoff]);
  // Starting ends with the bot's reply, finished or failed, or with the person writing first.
  useEffect(() => {
    if (kickoff.state === "starting" && (replies > kickoff.replies || !unstarted)) setKickoff({ state: "idle" });
  }, [kickoff, replies, unstarted]);
  const kickoffFailure: KickoffFailure | undefined = !unstarted || answering || starting ? undefined
    : kickoff.state === "failed" ? { kind: "request", error: kickoff.error }
    : failedReply ? { kind: "reply", ...failedReply }
    : undefined;
  const empty = !historyQuery.isPending && !historyQuery.error && messages.length === 0 && pending.length === 0;

  return (
    <>
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <ThreadHeader
          conversation={conversation}
          title={title}
          members={members}
          bot={directBot}
          computer={directComputer}
          activity={activity}
          canOpenPanel={!!panel && !wide}
          onOpenPanel={openPanel}
          liveScreen={liveScreen}
          voiceControl={headerVoiceControl}
        />
        <LookupNotice
          failed={[...(botsLookup.failed ? ["bot details"] : []), ...(isGroup && names.failed ? ["people's names"] : [])]}
          canPost={!readOnly && !archivedBot && !closedGroup && !groupArchived && !deletedBot}
          onRetry={() => {
            if (botsLookup.failed) botsLookup.retry();
            if (names.failed) names.retry();
          }}
        />
        {historyQuery.isPending ? (
          <ListSkeleton rows={4} label="Loading messages" />
        ) : (
          <FocusHandoffContext.Provider value={handFocus}>
          <RetryMessageContext.Provider value={historyQuery.retryPageOf}>
          <TakeoverActionContext.Provider value={takeoverAction}>
          <ChoiceContext.Provider value={choiceState}>
          <TurnAnnouncements history={historyQuery.history} live={lastLive} finished={liveFinished} bots={bots} fallbackBotId={directBot?.id} />
          <ThreadScroller
            contentKey={contentKey}
            liveMessage={lastLive}
            hasOlder={!!historyQuery.hasNextPage}
            loadingOlder={historyQuery.isFetchingNextPage}
            onLoadOlder={() => void historyQuery.fetchNextPage()}
            notice={
              historyQuery.error && (
                <div ref={historyError}>
                  <ErrorState title="Couldn't load earlier messages" message={errorMessage(historyQuery.error)} onRetry={retryHistory} />
                </div>
              )
            }
          >
            {empty && directBot && !archivedBot ? (
              <div className="flex flex-col items-center gap-2 px-6 py-8 text-center max-shell:py-[clamp(8px,calc(var(--app-height,100dvh)*0.32-8rem),11rem)]">
                <BotBuddy name={directBot.name} color={directBot.color} glyph={directBot.glyph} size={96} mood="hello" className="max-shell:size-[clamp(56px,calc(var(--app-height,100dvh)*0.14),112px)]" />
                <h2 className="m-0 max-w-full font-display text-xl font-semibold [overflow-wrap:anywhere]">
                  Start a chat with {directBot.name}
                </h2>
                <p className="m-0 max-w-[44ch] text-sm text-subtle [overflow-wrap:anywhere]">
                  {inSetup
                    ? starting
                      ? `${directBot.name} is getting ready. You can start typing now.`
                      : `Tell ${directBot.name} what you’d like help with and how you want the answer to look.`
                    : directBot.role || "Describe what you want to get done, or ask a question to get started."}
                </p>
              </div>
            ) : empty && (
              <EmptyState
                icon={archivedBot ? <BotBuddy name={archivedBot.name} color={archivedBot.color} glyph={archivedBot.glyph} size={40} /> : <GroupAvatar size="lg" />}
                title={archivedBot ? `${archivedBot.name} is archived` : closedGroup || groupArchived ? title : `Start ${title}`}
              >
                {archivedBot || closedGroup || groupArchived
                  ? "There are no messages in this chat."
                  : isGroup
                  ? "Mention a bot with @ to have it answer first, or just write and the right bot picks it up."
                  : "There are no messages in this chat yet."}
              </EmptyState>
            )}
            {marker?.atTop && messages.length > 0 && markerView}
            {rows.map(({ message, author, turnLabel }) => (
              <Fragment key={message.id}>
                {!handoffs.has(message.id) && (
                  // The row of one stored message: found by focus handoff (focusHandoff.ts), and skipped by layout
                  // and paint while far off screen (`thread-row` in styles.css). Its stretches keep the column's gap.
                  <div data-message-id={message.id} className="thread-row flex flex-col gap-5">
                  <MessageView
                    conversationId={conversation.id}
                    message={message}
                    author={author}
                    bots={bots}
                    computerName={author.type === "bot" && author.botId ? computers.byBot.get(author.botId)?.name : undefined}
                    showThinking={!handoffs.size}
                    streaming={message.id === streamingId}
                    turnLabel={turnLabel}
                    showRole={isGroup}
                    mentionNames={mentionNames}
                    onApproval={respondToApproval}
                    awaitingApproval={conversation.awaitingApproval}
                    approvalsBlocked={
                      closedGroup
                        ? "This chat is read-only because a bot in it was deleted."
                        : conversation.kind === "run" && (!conversation.ownerId || conversation.ownerId !== me.id)
                        ? "Only the owner of this run can answer approvals."
                        : undefined
                    }
                    personName={author.type === "user" ? personName(message) : undefined}
                    voiceReportedByName={author.type === "bot" ? voiceReporterName(message) : undefined}
                    onTogglePin={storedIds.has(message.id) ? togglePin : undefined}
                  />
                  </div>
                )}
                {marker?.afterId === message.id && markerView}
              </Fragment>
            ))}
            {/* Only the creation notice is here and the bot isn't about to speak: the person goes first. */}
            {unstarted && directBot && !answering && !starting && !kickoffFailure && messages.length > 0 && (
              <p className="m-0 text-center text-sm text-subtle [overflow-wrap:anywhere]">
                Send a message to tell {directBot.name} what you need.
              </p>
            )}
            {archivedBot && messages.length > 0 && (
              <div role="separator" aria-label={archivedDivider(archivedBot, me.id, Date.now())} className="flex items-center gap-3 text-[12px] text-subtle">
                <span className="h-px flex-1 bg-line" />
                {archivedDivider(archivedBot, me.id, Date.now())}
                <span className="h-px flex-1 bg-line" />
              </div>
            )}
            {pending.map((p) => (
              <PendingRow
                key={p.key}
                pending={p}
                note={pendingNote(p)}
                bots={bots}
                mentionNames={mentionNames}
                personName={personName(p.message)}
                onRetry={p.clientId ? () => retrySend(p.clientId!) : undefined}
                onDiscard={p.clientId ? () => discardSend(p.clientId!) : undefined}
              />
            ))}
            {(answering || starting) && (!streamingId || handoffs.size > 0) && (
              <WorkingRow bot={directBot ?? answeringBots[0]} label={workingLabel} />
            )}
            {kickoffFailure && directBot && <KickoffFailed bot={directBot} failure={kickoffFailure} isAdmin={isAdmin} onRetry={startKickoff} />}
            {error && (
              <div role="alert" className="flex flex-wrap items-center gap-2.5 rounded-panel border border-line bg-surface px-3.5 py-2.5 text-[13px]">
                <Icon.Alert size={16} className="text-danger" />
                <span className="flex-1">{chatErrorText(error)}</span>
                <Button size="sm" icon={<Icon.Retry size={14} />} onClick={retry}>
                  Retry
                </Button>
                <Button size="sm" variant="ghost" onClick={() => chat.clearError()}>
                  Dismiss
                </Button>
              </div>
            )}
          </ThreadScroller>
          </ChoiceContext.Provider>
          </TakeoverActionContext.Provider>
          </RetryMessageContext.Provider>
          </FocusHandoffContext.Provider>
        )}
        <div className="mx-auto w-full max-w-[840px] shell:px-6 shell:pb-6">
          {hasActiveScreen && activeScreenBot && activeScreenComputer && canOperate(activeScreenComputer)
            && canTakeControl && !isControllingScreen && !screenViewMounted && (
              <LazyPart what="The live preview" fallback={null}>
                <LivePreview
                  conversationId={conversation.id}
                  botId={activeScreenBot.id}
                  onOpen={() => openBrowserScreen(activeScreenBot.id, true)}
                />
              </LazyPart>
            )}
          {isControllingScreen && !screenViewMounted && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 border-t border-line bg-surface px-4 py-2 text-[12.5px] shell:mb-2 shell:rounded-panel shell:border"
            >
              <span className="flex min-w-0 items-center gap-2 font-medium text-ink">
                <StatusDot className="text-accent" />
                <span className="truncate">Controlling {activeScreenBot?.name ?? "bot"}&rsquo;s browser</span>
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button size="sm" variant="ghost" disabled={returningScreen} onClick={() => void handleReleaseScreen()}>
                  {returningScreen ? "Releasing…" : "Release"}
                </Button>
                <Button size="sm" variant="primary" onClick={() => openBrowserScreen(activeScreenBot?.id, true)}>
                  Open screen
                </Button>
              </div>
            </div>
          )}
          {archivedBot ? (
            <ArchivedBar bot={archivedBot} hasFiles={hasSavedFiles(directComputer)} />
          ) : closedGroup ? (
            <DeletedGroupBar />
          ) : groupArchived ? (
            <ArchivedGroupBar bots={members} />
          ) : deletedBot && !readOnly ? (
            <p className="m-0 border-t border-line bg-surface px-4 py-3 text-center text-[13px] text-subtle shell:rounded-panel shell:border">
              This bot was deleted. You can read this chat, but no one can message it.
            </p>
          ) : readOnly ? (
            conversation.kind === "run" && conversation.awaitingApproval ? (
              <PausedRunFooter
                conversation={conversation}
                isOwner={Boolean(conversation.ownerId) && conversation.ownerId === me.id}
              />
            ) : (
              <p className="m-0 border-t border-line bg-surface px-4 py-3 text-center text-[13px] text-subtle shell:rounded-panel shell:border">
                {conversation.kind === "bot-dm" ? "Bots talk here on their own. You can watch, but not post." : "This is a routine or webhook run. You can watch, but not post."}
              </p>
            )
          ) : (
            <>
              {voiceEligible && (voicePanelOpen || voice.active) && (
                <Suspense fallback={null}>
                  <VoiceCallPanel
                    bots={voiceBots}
                    selectedBotId={activeVoiceBotId}
                    onSelectBotId={setVoiceBotId}
                    voice={voice}
                    isAdmin={isAdmin}
                    onClose={() => setVoicePanelOpen(false)}
                  />
                </Suspense>
              )}
              <Composer
                showStarters={empty && !!directBot && !starting && !inSetup && !voicePanelOpen && !voice.active}
                conversationId={conversation.id}
                targetName={title}
                mentionable={mentionable}
                knownBots={knownBots}
                group={isGroup}
                bot={directBot}
                mayManageBot={!!directBot && mayManage(directBot.createdBy)}
                computerName={directComputer?.name}
                busy={answering}
                voiceControl={composerVoiceControl}
                answering={composerAnswering}
                onSend={onComposerSend}
                onStop={onComposerStop}
                choices={offered?.options}
                onChoiceMatch={setHighlighted}
              />
            </>
          )}
        </div>
      </main>
      {panel && wide && (
        <WorkspacePanel label={isGroup ? "Members" : `${title} details`} tab={panelTab}>
          {panel}
        </WorkspacePanel>
      )}
      {panel && !wide && (
        <Drawer
          open={panelOpen}
          onClose={() => {
            setPanelOpen(false);
            setAutoExpandScreen(false);
          }}
          title={isGroup ? "Members" : !directBot?.computer.enabled ? `${title} details` : shell ? `${title}’s workspace` : (
            <MobileWorkspaceTitle bot={directBot} computer={directComputer} loading={computersPending} activity={activity} />
          )}
          className="max-shell:w-full max-shell:border-l-0 max-shell:pl-[env(safe-area-inset-left)]"
          wide={panelTab !== "details"}
        >
          {panel}
        </Drawer>
      )}
    </>
  );
}

/** Footer banner for a background routine/webhook run paused waiting for approval or takeover. */
function PausedRunFooter({ conversation, isOwner }: { conversation: Conversation; isOwner: boolean }) {
  const client = useQueryClient();
  const toast = useToast();
  const pending = conversation.awaitingApproval!;
  const now = useNow(pending.expiresAt !== undefined);
  const remaining = pending.expiresAt !== undefined ? Math.max(0, pending.expiresAt - now) : null;
  const cancel = useMutation({
    mutationFn: () => api.conversations.cancelApproval(conversation.id),
    onSuccess: () => {
      toast.success("Paused run cancelled.");
      void client.invalidateQueries({ queryKey: qk.conversations.detail(conversation.id) });
      void client.invalidateQueries({ queryKey: qk.conversations.messages(conversation.id) });
      void client.invalidateQueries({ queryKey: qk.approvals.list });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const source = pending.source;
  const unsignedWebhook = source?.kind === "webhook" && source.signatureScheme === "none";
  const label = pending.kind === "human_takeover" ? "Paused waiting for your takeover" : "Paused waiting for approval";

  return (
    <div
      role="region"
      aria-label="Paused run"
      className="flex flex-wrap items-center gap-3 border-t border-line bg-surface px-4 py-3 text-[13px] max-shell:pb-[max(12px,env(safe-area-inset-bottom))] shell:rounded-panel shell:border"
    >
      {pending.kind === "human_takeover" ? (
        <Icon.Computers size={16} className="shrink-0 text-accent" />
      ) : (
        <Icon.Shield size={16} className="shrink-0 text-accent" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <strong className="font-semibold">{label}</strong>
          {unsignedWebhook && <Pill tone="danger">Unsigned webhook</Pill>}
          {remaining !== null && (
            <span className="font-mono text-[12px] text-subtle">
              {remaining > 0 ? `· Expires in ${humanSpan(remaining)}` : "· Expiring…"}
            </span>
          )}
          {source && (
            <span className="text-subtle">
              ·{" "}
              {source.kind === "routine" ? (
                <Link to="/routines/$routineId" params={{ routineId: source.routineId }} className="text-accent hover:underline">
                  Routine: {source.name}
                </Link>
              ) : (
                <Link to="/webhooks/$endpointId" params={{ endpointId: source.endpointId }} className="text-accent hover:underline">
                  Webhook: {source.name}
                </Link>
              )}
            </span>
          )}
        </div>
        {!isOwner && (
          <p className="m-0 mt-1 text-[12px] text-subtle">
            Only the owner of this run can approve or cancel it.
          </p>
        )}
      </div>
      {isOwner && (
        <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate()}>
          Cancel run
        </Button>
      )}
    </div>
  );
}

/** useChat errors carry the raw response body; turn it into a sentence. */
export function chatErrorText(err: Error): string {
  const msg = err.message?.trim() ?? "";
  try {
    const parsed = JSON.parse(msg) as { error?: { code?: string; message?: string } };
    if (parsed.error?.code === "turn_in_progress") return "A bot is still answering in this chat. Try again when it's done.";
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // Not JSON: a plain sentence from the stream's error chunk, or a network error.
  }
  if (!msg || msg.startsWith("{") || msg.startsWith("<") || msg.length > 300) return "The reply didn't finish. Check the server and try again.";
  if (msg === "Failed to fetch" || msg.includes("NetworkError")) return "Couldn't reach the Botyard server. Check that it is running.";
  return msg;
}

interface Row {
  message: ChatMessage;
  author: ReturnType<typeof resolveAuthor>;
  turnLabel?: string;
}

/** Resolves authors and, in group chats, numbers bot turns since the last user message. */
function buildRows(messages: ChatMessage[], conversation: Conversation, bots: ReadonlyMap<string, Bot>, fallbackBotId?: string): Row[] {
  let turns = 0;
  return messages.map((message) => {
    const author = resolveAuthor(message, bots, fallbackBotId);
    if (author.type === "user") turns = 0;
    if (conversation.kind !== "group" || author.type !== "bot") return { message, author };
    turns++;
    return { message, author, turnLabel: `bot turn ${turns} of ${conversation.maxBotTurns}` };
  });
}

/** A message no bot has read yet: the message as sent, and a line saying when it will be read. */
function PendingRow({
  pending,
  note,
  bots,
  mentionNames,
  personName,
  onRetry,
  onDiscard,
}: {
  pending: PendingMessage;
  note: string;
  bots: ReadonlyMap<string, Bot>;
  mentionNames: string[];
  personName: string | undefined;
  onRetry: (() => void) | undefined;
  onDiscard: (() => void) | undefined;
}) {
  const failed = pending.state === "failed";
  return (
    <div className="flex flex-col gap-1" data-pending={pending.state}>
      <div className={failed ? undefined : "opacity-70"}>
        <MessageView message={pending.message} author={{ type: "user" }} bots={bots} mentionNames={mentionNames} personName={personName} />
      </div>
      <div className={`flex flex-wrap items-center gap-2 text-[12px] leading-4 text-subtle ${personName ? "pl-11" : "justify-end"}`}>
        <span role={failed ? "alert" : "status"} className="inline-flex items-center gap-1.5">
          {failed ? <Icon.Alert size={12} className="text-danger" /> : <Icon.Pause size={12} />}
          {note}
        </span>
        {failed && onRetry && (
          <Button size="sm" icon={<Icon.Retry size={14} />} onClick={onRetry}>
            Send again
          </Button>
        )}
        {failed && onDiscard && (
          <Button size="sm" variant="ghost" onClick={onDiscard}>
            Remove
          </Button>
        )}
      </div>
    </div>
  );
}

function WorkingRow({ bot, label }: { bot?: Bot; label?: string }) {
  return (
    <div className="flex items-center gap-3">
      {bot ? <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={32} mood="working" /> : <GroupAvatar />}
      <Thinking label={label ?? `${bot?.name ?? "A bot"} is working`} />
    </div>
  );
}

/** Memoized: its props are stored objects, primitives and stable callbacks, so stream chunks pass it by. */
const ThreadHeader = memo(function ThreadHeader({
  conversation,
  title,
  members,
  bot,
  computer,
  activity,
  canOpenPanel,
  onOpenPanel,
  liveScreen,
  voiceControl,
}: {
  conversation: Conversation;
  title: string;
  members: Bot[];
  bot?: Bot;
  computer?: Computer;
  activity?: Activity;
  /** True when the details panel is not shown inline and opens as a drawer. */
  canOpenPanel: boolean;
  onOpenPanel: () => void;
  /** Shown on narrow viewports when a bot's computer has an active browser/screen. */
  liveScreen?: { controlling: boolean; onOpen: () => void };
  voiceControl?: ReactNode;
}) {
  const isGroup = conversation.kind === "group";
  const { user } = useViewer();
  const names = usePeopleNames(conversation);
  const directory = useDirectory(isGroup && namesMissing([conversation.ownerId, ...(conversation.memberIds ?? [])], user.id, names, true));
  const compact = useCompactNow(conversation.id);
  const navigate = useNavigate();
  const people = peopleLabel(conversationPeople(conversation, user.id, directory, names));
  const showComputer = Boolean(bot?.computer.enabled && !bot.archived);
  const showMembers = Boolean(isGroup && canOpenPanel);
  const hasStatusStrip = Boolean(bot?.archived || liveScreen || showComputer || showMembers);
  return (
    <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-1 border-b border-line bg-surface pr-1 shell:h-14 shell:flex-nowrap shell:gap-3 shell:px-6">
      <div className="flex min-h-14 min-w-0 flex-1 items-center gap-1.5 py-1.5 shell:min-h-0 shell:gap-3 shell:py-0">
        <BackLink />
        {bot ? (
          // A bot and this chat are one thing: its name opens its details.
          <Link to="/chats/bots/$botId" params={{ botId: bot.id }} tabIndex={-1} aria-hidden="true" className="shrink-0">
            <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={36} mood={activity === "controlling" ? "idle" : activity} />
          </Link>
        ) : isGroup ? (
          <GroupAvatar className={showMembers ? "max-shell:hidden" : undefined} />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="m-0 truncate font-display text-[17px] font-semibold leading-tight shell:text-[18px]">
            {bot ? (
              <Link to="/chats/bots/$botId" params={{ botId: bot.id }} title={`${bot.name}'s details`} className="text-ink hover:underline">
                {title}
              </Link>
            ) : (
              title
            )}
          </h1>
          <span className="truncate text-[12px] leading-4 text-subtle">
            {isGroup ? (
              <>
                {people}
                {members.length > 0 && `, ${members.map((b) => (b.archived ? `${b.name} (archived)` : b.name)).join(", ")}`} · max {conversation.maxBotTurns} bot turns per message
              </>
            ) : bot ? (
              <BotHeaderSubtitle bot={bot} />
            ) : (
              conversation.kind === "bot-dm" && "Between bots"
            )}
          </span>
        </div>
      </div>
      {hasStatusStrip && (
        <div className={cn("flex min-w-0 items-center gap-2 shell:order-2 shell:basis-auto shell:flex-nowrap shell:p-0",
          liveScreen ? "order-3 basis-full flex-wrap px-3 pb-1" : "order-2")}>
          {bot?.archived && (
            <Pill className="text-subtle max-shell:h-7 max-shell:px-2.5">
              <Icon.Archive size={13} strokeWidth={2} />
              Archived
            </Pill>
          )}
          {liveScreen && (
            <button
              type="button"
              onClick={liveScreen.onOpen}
              className="inline-flex shrink-0 cursor-pointer items-center rounded-full max-shell:min-h-11"
              aria-label={liveScreen.controlling ? "Open private browser control" : "Open live browser screen"}
            >
              <Pill tone={liveScreen.controlling ? "accent" : "ready"} dot className="max-shell:h-7 max-shell:px-2.5">
                {liveScreen.controlling ? "Control" : "Screen"}
              </Pill>
            </button>
          )}
          {showComputer &&
            (canOpenPanel ? (
              <button
                type="button"
                onClick={onOpenPanel}
                className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-full max-shell:min-h-11 shell:max-w-[180px] wide:max-w-none"
                aria-haspopup="dialog"
                aria-label={computer ? `Computer ${computer.name}: ${computer.state}. Show details` : "Show computer details"}
              >
                <ComputerPill computer={computer} compact={!liveScreen} />
              </button>
            ) : (
              <ComputerPill computer={computer} className="shell:max-w-[180px] wide:max-w-none" />
            ))}
          {showMembers && (
            <Button size="sm" aria-haspopup="dialog" onClick={onOpenPanel} className="max-shell:min-h-11 max-[380px]:size-11 max-[380px]:px-0 shell:h-9 shell:px-3.5">
              <Icon.Group className="min-[380px]:hidden" />
              <span className="max-[380px]:sr-only">Members</span>
            </Button>
          )}
        </div>
      )}
      <div className="order-2 flex shrink-0 items-center shell:order-3 shell:gap-3">
        {voiceControl}
        {!isGroup && canOpenPanel && (
          <IconButton label="Show details" className={showComputer ? "max-shell:hidden" : undefined} onClick={onOpenPanel}>
            <Icon.Panel size={18} />
          </IconButton>
        )}
        <Menu
          trigger={
            <IconButton label="Chat options" disabled={compact.isPending}>
              <Icon.More size={18} />
            </IconButton>
          }
          items={[
            ...(bot ? [{ label: "Bot details", onSelect: () => void navigate({ to: "/chats/bots/$botId", params: { botId: bot.id } }) }] : []),
            {
              label: "Open memory",
              onSelect: () => void navigate({ to: "/memory", search: bot ? { scope: "bot", botId: bot.id } : { scope: "user" } }),
            },
            { label: "Summarise older messages now", onSelect: () => compact.mutate() },
          ]}
        />
      </div>
    </header>
  );
});

function ComputerPill({ computer, compact, className }: { computer?: Computer; compact?: boolean; className?: string }) {
  const style = cn("min-w-0 max-w-full max-shell:h-8 max-shell:px-2.5", compact && "max-[380px]:h-10 max-[380px]:min-w-11 max-[380px]:justify-center max-[380px]:px-1.5", className);
  if (!computer) {
    return <Pill className={style}><Icon.Computers size={16} /><span className={compact ? "max-[380px]:hidden" : undefined}>Computer</span></Pill>;
  }
  return (
    <StatusPill state={computer.state} className={style}>
      {compact && <Icon.Computers size={15} className="shell:hidden" />}
      <span className={cn("min-w-0 truncate font-mono", compact && "max-shell:hidden")}>{computer.name}</span>
      <span className={cn("shrink-0", compact && "max-[380px]:hidden")}><span className={compact ? "max-shell:hidden" : undefined}>· </span>{statusWord(computer.state)}</span>
    </StatusPill>
  );
}

function statusWord(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Direct chat header: the bot's role and, for admins, its pinned model. Nothing when there is neither. */
function BotHeaderSubtitle({ bot }: { bot: Bot }) {
  const { role, model } = botSubtitle(bot);
  if (!model) return <>{role}</>;
  return (
    <>
      {role}
      <span className={cn("font-mono", role && "max-shell:hidden")}>{role && <span> · </span>}{model}</span>
    </>
  );
}
