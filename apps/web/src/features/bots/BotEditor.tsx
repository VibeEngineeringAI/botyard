import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Bot, BotInput, BotPatch, Computer, ModelPolicy, PublicProvider } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useWorkspaceFeatures } from "../../lib/memory.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { bytes } from "../../lib/format.ts";
import { cn } from "../../lib/cn.ts";
import { Button, Dialog, ErrorState, Icon, IconButton, ListSkeleton, Mono, PageHeader, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useUnsavedChanges } from "../settings/useUnsavedChanges.tsx";
import { useNow } from "../chat/hooks.ts";
import { useArchivedChat } from "./archivedChat.ts";
import { activeBots, agoLabel, archiverName, DeleteBotDialog, hasSavedFiles, purgeDate, restoreHint, RETENTION_DAYS, savedBytes, useBotArchive, useBotLifecycle } from "./archive.tsx";
import { isDirty, newDraft, serverError, toDraft, toInput, toPatch, validate, type BotDraft } from "./botForm.ts";
import { readNewBotState, type NewBotSeed } from "./quickStart.ts";
import { WorkspaceDefaultHint } from "./RoutingSection.tsx";
import { ModelSection } from "./ModelSection.tsx";
import { ApprovalsSection, ComputerSection, IdentitySection, MessagingSection, PurposeSection, VoiceSection } from "./Sections.tsx";

/**
 * Loads what the editor needs, then renders it. `botId` undefined means a new bot.
 * Providers and policies are admin-only routes, so members never request them.
 */
function useEditorData(botId: string | undefined, isAdmin: boolean) {
  const [bot, providers, bots, computers, policies] = useQueries({
    queries: [
      { queryKey: qk.bots.detail(botId ?? ""), queryFn: () => api.bots.get(botId!), enabled: !!botId },
      { queryKey: qk.providers.all, queryFn: api.providers.list, enabled: isAdmin },
      { queryKey: qk.bots.list, queryFn: api.bots.list },
      { queryKey: qk.computers.list, queryFn: api.computers.list, retry: false },
      { queryKey: qk.models.policies, queryFn: api.models.policies, enabled: isAdmin, retry: false },
    ],
  });
  const required = [...(botId ? [bot] : []), ...(isAdmin ? [providers] : []), bots];
  return { bot, providers, bots, computers, policies, required };
}

export function BotPage() {
  const { botId } = useParams({ from: "/chats/bots/$botId/advanced" });
  return <EditorLoader key={botId} botId={botId} />;
}

export function NewBotPage() {
  const router = useRouter();
  const state = useRouterState({ select: (s) => s.location.state });
  // What the New bot dialog carried over via "More options"; a direct visit carries nothing.
  const incoming = readNewBotState(state);
  const entry = state.__TSR_key ?? state.key;
  const [carried, setCarried] = useState({ entry, seed: incoming });
  // The dialog stays reachable on this page, so a second "More options" starts the form over with its choices.
  if (incoming && entry !== carried.entry) setCarried({ entry, seed: incoming });
  useEffect(() => {
    // Consume it, so Back/Forward or a reload after cancelling or creating doesn't refill a stale draft.
    if (incoming) void router.navigate({ to: "/chats/new", replace: true, state: {} });
  }, [entry]);
  return <EditorLoader key={`new:${carried.entry ?? ""}`} seed={carried.seed} />;
}

function EditorLoader({ botId, seed }: { botId?: string; seed?: NewBotSeed }) {
  const { isAdmin } = useViewer();
  const { bot, providers, bots, computers, policies, required } = useEditorData(botId, isAdmin);
  const failed = required.find((q) => q.error);
  if (failed) {
    const notFound = failed.error instanceof ApiError && failed.error.isNotFound && failed === bot;
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title={botId ? "Bot" : "New bot"} leading={<BackToList />} />
        <ErrorState
          title={notFound ? "This bot doesn't exist" : "Couldn't load this bot"}
          message={notFound ? "It may have been deleted. Pick another bot from the list." : errorMessage(failed.error)}
          onRetry={notFound ? undefined : () => required.forEach((q) => void q.refetch())}
        />
      </main>
    );
  }
  if (required.some((q) => q.isPending)) {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title={botId ? "Bot" : "New bot"} leading={<BackToList />} />
        <ListSkeleton rows={6} label="Loading bot" />
      </main>
    );
  }
  const computer = botId ? computers.data?.items.find((c) => c.botId === botId) : undefined;
  return (
    <BotEditor
      bot={bot.data}
      providers={providers.data?.items ?? []}
      policies={policies.data?.items}
      bots={bots.data!.items}
      computer={computer}
      seed={seed}
    />
  );
}

const backLink = "-ml-2 flex size-11 shrink-0 items-center justify-center rounded-control text-ink hover:bg-sunken";

function BackToList({ archived = false }: { archived?: boolean }) {
  return (
    <Link to={archived ? "/chats/archived" : "/chats"} aria-label={archived ? "Archived bots" : "Back to chats"} className={cn(backLink, "shell:hidden")}>
      <Icon.Back size={18} />
    </Link>
  );
}

/** These settings are one step in from a bot's short page, so the way back shows at every width. */
function BackToDetails({ bot }: { bot: Bot }) {
  return (
    <Link to="/chats/bots/$botId" params={{ botId: bot.id }} aria-label={`Back to ${bot.name}`} className={backLink}>
      <Icon.Back size={18} />
    </Link>
  );
}

export interface BotEditorProps {
  /** The stored bot, or undefined to create one. Members get it without model fields. */
  bot?: Bot;
  /** Admins only; empty for members. */
  providers: PublicProvider[];
  /** Admins only. Undefined while unavailable. */
  policies?: ModelPolicy[];
  bots: Bot[];
  computer?: Computer;
  /** For a new bot: the name, role, colour and shape already chosen in the New bot dialog. */
  seed?: NewBotSeed;
}

export function BotEditor({ bot, providers, policies, bots, computer, seed }: BotEditorProps) {
  const { isAdmin, mayManage, user } = useViewer();
  const features = useWorkspaceFeatures();
  // Only admins can list people; members see other people's bots without their creator's name.
  const people = useQuery({ queryKey: qk.users.list, queryFn: api.users.list, enabled: isAdmin, retry: false, staleTime: 60_000 });
  const creatorOf = (id: string) => {
    if (id === user.id) return "Your bot";
    const person = people.data?.items.find((u) => u.id === id)?.name;
    return person ? `${person}'s bot` : undefined;
  };
  // Everyone may chat with any bot; changing or deleting it needs its creator or an admin (403 `not_owner` otherwise).
  const canManage = !!bot && mayManage(bot.createdBy);
  // An archived bot can't be changed (409 `archived`) until it is restored.
  const archived = bot?.archived ? bot : undefined;
  const readOnly = !!bot && (!canManage || !!archived);
  const { archive } = useBotArchive();
  const pendingLifecycle = useBotLifecycle(bot?.id);
  const scope = { models: isAdmin };
  const client = useQueryClient();
  const navigate = useNavigate();
  // "Needs you" above the chats links here with #connections; that opens nothing else and writes nothing.
  const focusRequests = useLocation({ select: (l) => l.hash === "connections" });
  const toast = useToast();
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);

  const [baseline, setBaseline] = useState<Bot | undefined>(bot);
  const [initial] = useState<BotDraft>(() => (bot ? toDraft(bot) : newDraft(providers, bots)));
  const baselineDraft = useMemo(() => (baseline ? toDraft(baseline) : initial), [baseline, initial]);
  // The seed is a change from the blank form, so leaving with it asks before discarding.
  const [draft, setDraft] = useState<BotDraft>(() => (!bot && seed ? { ...baselineDraft, ...seed } : baselineDraft));
  const [submitted, setSubmitted] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; field?: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [changedElsewhere, setChangedElsewhere] = useState<Bot | null>(null);

  const dirty = isDirty(baselineDraft, draft, providers, scope);
  // Standing instructions have their own draft and Save button (PurposeSection); leaving would lose them just the same.
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState(0);
  const unsaved = dirty || instructionsDirty;
  const clientErrors = validate(draft, providers, scope);
  const errors = { ...(submitted ? clientErrors : {}), ...(saveError?.field ? { [saveError.field]: saveError.message } : {}) };

  // Live updates: follow the server when there is nothing to lose, otherwise say so.
  useEffect(() => {
    if (!bot || !baseline || bot.updatedAt === baseline.updatedAt) return;
    if (!dirty) {
      setBaseline(bot);
      setDraft(toDraft(bot));
    } else setChangedElsewhere(bot);
    // Only a new server version matters here, not every keystroke.
  }, [bot?.updatedAt]);

  const update = (change: (d: BotDraft) => BotDraft) => {
    setDraft(change);
    setSaveError(null);
  };

  // Navigations we start ourselves after saving or deleting skip the guard.
  const { leaving, dialog } = useUnsavedChanges(unsaved, baseline ? `Your changes to ${baseline.name} will be lost.` : "This bot hasn't been created yet.");

  type SaveVars = { kind: "create"; input: BotInput } | { kind: "update"; id: string; name: string; patch: BotPatch };
  const save = useDiscardableMutation({
    mutationFn: async (vars: SaveVars) => {
      if (vars.kind === "create") {
        const created = await api.bots.create(vars.input);
        // A new bot's first job is to ask what it is for: go straight to its chat, where it speaks first.
        const chat = await api.conversations.create({ kind: "direct", botIds: [created.id] }).catch(() => undefined);
        return { kind: "create" as const, bot: created, chat };
      }
      return { kind: "update" as const, bot: await api.bots.update(vars.id, vars.patch) };
    },
    onSuccess: (result, vars) => {
      const saved = result.bot;
      client.setQueryData(qk.bots.detail(saved.id), saved);
      void client.invalidateQueries({ queryKey: qk.bots.list });
      if (vars.kind === "create" ? saved.computer.enabled : vars.patch.computer !== undefined) {
        void client.invalidateQueries({ queryKey: qk.computers.all });
      }
      if (result.kind === "create") {
        if (result.chat) void client.invalidateQueries({ queryKey: qk.conversations.list });
        toast.success(`${saved.name} created.`);
        if (!pageGuard.shown.current) return;
        setSubmitted(false);
        setChangedElsewhere(null);
        leaving.current = true;
        if (result.chat) void navigate({ to: "/chats/$conversationId", params: { conversationId: result.chat.id } });
        else void navigate({ to: "/chats/bots/$botId", params: { botId: saved.id } });
        return;
      }
      toast.success("Saved.");
      if (!pageGuard.shown.current) return;
      setSubmitted(false);
      setChangedElsewhere(null);
      setBaseline(saved);
      setDraft(toDraft(saved));
    },
    onError: (err, vars) => {
      const failure = serverError(err);
      if (!pageGuard.shown.current) {
        toast.error(vars.kind === "create" ? `${vars.input.name} was not created. ${failure.message}` : `Changes to ${vars.name} were not saved. ${failure.message}`);
        return;
      }
      setSaveError(failure);
    },
  });

  const restart = useDiscardableMutation({
    mutationFn: (target: { id: string; name: string }) => api.bots.restartSetup(target.id),
    onSuccess: (saved) => {
      client.setQueryData(qk.bots.detail(saved.id), saved);
      void client.invalidateQueries({ queryKey: qk.bots.list });
      toast.success(`${saved.name} will ask what it is for the next time you message it.`);
      if (restartGuard.shown.current) {
        setConfirmRestart(false);
        setBaseline(saved);
      }
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const canRestart = !!baseline && !readOnly && baseline.setup?.state !== "pending";
  const restartGuard = useTakeBack(confirmRestart && canRestart, [restart], () => setConfirmRestart(false));

  const [instructionsError, setInstructionsError] = useState<string | null>(null);
  const [instructionsConflict, setInstructionsConflict] = useState(false);
  const [instructionsSavedSeq, setInstructionsSavedSeq] = useState(0);
  const saveInstructions = useDiscardableMutation({
    mutationFn: (target: { id: string; instructions: string; purpose: string; ifSetupRevision: number }) =>
      api.bots.update(target.id, {
        instructions: target.instructions,
        purpose: target.purpose,
        ifSetupRevision: target.ifSetupRevision,
      }),
    onSuccess: (saved) => {
      client.setQueryData(qk.bots.detail(saved.id), saved);
      void client.invalidateQueries({ queryKey: qk.bots.list });
      toast.success("Instructions saved.");
      if (pageGuard.shown.current) {
        setInstructionsError(null);
        setInstructionsConflict(false);
        setInstructionsSavedSeq((n) => n + 1);
        setBaseline(saved);
      }
    },
    onError: (err, target) => {
      const msg = errorMessage(err);
      const isConflict = err instanceof ApiError && err.code === "precondition_failed";
      if (isConflict) {
        void client.invalidateQueries({ queryKey: qk.bots.detail(target.id) });
        void client.invalidateQueries({ queryKey: qk.bots.list });
      }
      if (pageGuard.shown.current) {
        setInstructionsError(msg);
        setInstructionsConflict(isConflict);
      } else {
        toast.error(msg);
      }
    },
  });

  const message = useDiscardableMutation({
    // The server returns the existing direct chat with this bot when there is one.
    mutationFn: (botId: string) => api.conversations.create({ kind: "direct", botIds: [botId] }),
    onSuccess: (c) => {
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      if (!pageGuard.shown.current) return;
      void navigate({ to: "/chats/$conversationId", params: { conversationId: c.id } });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const pageGuard = useTakeBack(true, [save, message, saveInstructions], () => {});
  const saveSending = save.isPending && !save.isPaused;

  const { discard: discardSave } = save;
  const { discard: discardInstructions } = saveInstructions;
  useEffect(() => {
    if (readOnly) {
      discardSave();
      discardInstructions();
    }
  }, [readOnly, discardSave, discardInstructions]);

  const submit = () => {
    if (save.busy()) return;
    setSubmitted(true);
    setSaveError(null);
    if (Object.keys(clientErrors).length) {
      // Let the error messages render, then take the user to the first one.
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus());
      return;
    }
    const vars: SaveVars = baseline
      ? // `null` clears a model field; see BotPatchBody.
        { kind: "update", id: baseline.id, name: baseline.name, patch: toPatch(baseline, draft, providers, scope) as BotPatch }
      : { kind: "create", input: toInput(draft, providers, scope) };
    save.mutate(vars);
  };

  const openChat = () => {
    if (!baseline || message.busy()) return;
    message.mutate(baseline.id);
  };

  const discard = () => {
    if (save.discard() === "sent") return;
    setDraft(changedElsewhere ? toDraft(changedElsewhere) : baselineDraft);
    if (changedElsewhere) setBaseline(changedElsewhere);
    setChangedElsewhere(null);
    setSubmitted(false);
    setSaveError(null);
  };

  const name = baseline?.name ?? "";
  const problemCount = submitted ? Object.keys(clientErrors).length : 0;
  // Archived bots can't be messaged: offer only active ones, but keep any already allowed so they can be unticked.
  const others = activeBots(bots, [...draft.canMessage, ...draft.connectedBots]).filter((b) => b.id !== baseline?.id);

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={
          <>
            {baseline && !archived ? <BackToDetails bot={baseline} /> : <BackToList archived={!!archived} />}
            <BotBuddy name={draft.name} color={draft.color} glyph={draft.glyph} size={36} className={cn(archived && "opacity-50")} />
          </>
        }
        title={baseline ? (readOnly ? name : `Edit ${name}`) : "New bot"}
        subtitle={baseline ? (archived ? undefined : "Advanced settings") : "Not saved yet"}
        actions={
          <>
            {unsaved && <span className="hidden text-[12px] text-subtle wide:inline">Unsaved changes</span>}
            {archived && <OpenChatLink bot={archived} />}
            {baseline && !archived && (
              <span className="shell:hidden">
                <ActionHint reason={message.isPending && "Opening…"}>
                  <IconButton label={`Chat with ${name}`} variant="secondary" disabled={message.isPending} onClick={openChat}>
                    <Icon.Chats size={16} />
                  </IconButton>
                </ActionHint>
              </span>
            )}
            {baseline && !archived && (
              <Button icon={<Icon.Chats size={16} />} loading={message.isPending} onClick={openChat} className="max-shell:hidden">
                Open chat
              </Button>
            )}
            {dirty && baseline && !readOnly && (
              <Button disabled={saveSending} onClick={discard} className="max-shell:hidden">
                Discard
              </Button>
            )}
            {!readOnly && (
              <ActionHint reason={!!baseline && !dirty && (instructionsDirty ? "Save instructions below" : "No changes")}>
                <Button type="submit" form={formId} variant="primary" loading={save.isPending} disabled={!!baseline && !dirty}>
                  {baseline ? "Save" : "Create"}
                </Button>
              </ActionHint>
            )}
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <form
          id={formId}
          ref={formRef}
          noValidate
          aria-label={baseline ? (readOnly ? name : `Edit ${name}`) : "New bot"}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className="mx-auto flex w-full max-w-[1120px] flex-col gap-4 p-4 shell:gap-5 shell:p-6"
        >
          {archived && <ArchivedBanner bot={archived} canManage={canManage} computer={computer} onDelete={() => setConfirmDelete(true)} />}
          {archived && dirty && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-danger bg-surface px-4 py-3 text-[13px]">
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
                <span>
                  {name} was archived while you were editing, so your changes can't be saved.{" "}
                  {canManage ? "Restore it to keep them, or discard them." : "They are shown below until you discard them."}
                </span>
              </span>
              <Button size="sm" onClick={discard}>
                Discard changes
              </Button>
            </div>
          )}
          {archived && (
            <p role="note" className="m-0 flex items-start gap-2 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <Icon.Info size={16} className="mt-0.5 shrink-0 text-accent" />
              <span>
                An archived bot can't be changed. {canManage ? "Restore it first. " : ""}Its name stays taken while it's archived, so a new bot can't be called {name}.
              </span>
            </p>
          )}
          {readOnly && !archived && (
            <p role="note" className="m-0 flex items-start gap-2 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <Icon.Info size={16} className="mt-0.5 shrink-0 text-accent" />
              <span>
                You can chat with {name} and use its computer.{" "}
                {baseline?.createdBy
                  ? "Only the person who created it, or an admin, can change or delete it."
                  : "Only an admin can change or delete it."}
              </span>
            </p>
          )}
          {!baseline && !isAdmin && (
            <p className="m-0 text-[13px] text-subtle">You'll be this bot's creator: you and admins can change or delete it. Everyone in the workspace can chat with it.</p>
          )}
          {dirty && baseline && !readOnly && (
            <div className="flex items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-2.5 text-[13px] shell:hidden">
              <span className="text-subtle">Unsaved changes</span>
              <Button size="sm" disabled={saveSending} onClick={discard}>
                Discard
              </Button>
            </div>
          )}
          {save.isPaused && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-center gap-2">
                <Icon.Info size={16} className="shrink-0 text-accent" />
                <span>
                  {save.variables?.kind === "create"
                    ? `You're offline. ${save.variables.input.name} will be created when you're back online. Cancel to not create it.`
                    : `You're offline. Your changes to ${save.variables?.name ?? name} will be saved when you're back online. Cancel to keep editing.`}
                </span>
              </span>
              <Button size="sm" onClick={() => save.discard()}>
                Cancel
              </Button>
            </div>
          )}
          {message.isPaused && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-center gap-2">
                <Icon.Info size={16} className="shrink-0 text-accent" />
                <span>You're offline. Chat with {name} will open when you're back online.</span>
              </span>
              <Button size="sm" onClick={() => message.discard()}>
                Cancel
              </Button>
            </div>
          )}
          {changedElsewhere && !readOnly && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-center gap-2">
                <Icon.Info size={16} className="text-accent" />
                Someone else changed this bot while you were editing. Saving keeps your version of the fields you changed.
              </span>
              <Button size="sm" disabled={saveSending} onClick={discard}>
                Load their version
              </Button>
            </div>
          )}
          {(saveError || problemCount > 0) && (
            <div role="alert" className="flex items-start gap-2.5 rounded-panel border border-danger bg-surface px-4 py-3 text-[13px]">
              <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
              <span>
                {saveError ? (
                  <>
                    <strong className="font-semibold">Couldn't save. </strong>
                    {saveError.message}
                  </>
                ) : (
                  <>
                    <strong className="font-semibold">Check the highlighted {problemCount === 1 ? "field" : `${problemCount} fields`}. </strong>
                    Nothing was saved yet.
                  </>
                )}
              </span>
            </div>
          )}
          {/* Two independent columns when wide (no row gaps under short cards); one column in reading order when narrow. */}
          {/* A disabled fieldset turns every control inside read-only for people who may not change this bot. */}
          {baseline ? (
            <div className="mb-4 shell:mb-5">
              <PurposeSection
                // A new key drops an instructions draft the person chose to discard.
                key={instructionsDraft}
                bot={baseline}
                onInstructionsDirty={setInstructionsDirty}
                canManage={!readOnly}
                mayManageBot={canManage}
                archived={!!archived}
                showInstructions={canManage}
                autoRewriteInstructions={features.data?.autoRewriteInstructions}
                featuresError={features.isError}
                onRetryFeatures={() => void features.refetch()}
                confirming={confirmRestart}
                onConfirm={() => setConfirmRestart(true)}
                onRestart={() => restartGuard.once(() => restart.mutate({ id: baseline.id, name: baseline.name }))}
                onCancelRestart={restartGuard.close}
                restarting={restart.isPending}
                restartPaused={restart.isPaused}
                restartSending={restartGuard.sending}
                onSaveInstructions={({ instructions, purpose, ifSetupRevision }) => {
                  setInstructionsError(null);
                  setInstructionsConflict(false);
                  saveInstructions.mutate({ id: baseline.id, instructions, purpose, ifSetupRevision });
                }}
                savingInstructions={saveInstructions.isPending}
                instructionsSavedSeq={instructionsSavedSeq}
                instructionsError={instructionsError}
                instructionsConflict={instructionsConflict}
                instructionsPaused={saveInstructions.isPaused}
                onCancelSaveInstructions={() => {
                  saveInstructions.discard();
                  setInstructionsError(null);
                  setInstructionsConflict(false);
                }}
                onReloadInstructions={() => {
                  setInstructionsError(null);
                  setInstructionsConflict(false);
                  void client.invalidateQueries({ queryKey: qk.bots.detail(baseline.id) });
                }}
              />
            </div>
          ) : (
            <p className="m-0 mb-4 rounded-panel border border-line bg-surface px-4 py-3 text-[13px] text-subtle shell:mb-5">
              Only the name is needed; the rest has defaults you can change later. When you create it, its chat opens and it asks what you need. You don&rsquo;t write a prompt.
            </p>
          )}
          <fieldset disabled={readOnly || save.isPending} className="m-0 min-w-0 border-0 p-0 @container">
            <div className="flex flex-col gap-4 shell:gap-5 @[900px]:grid @[900px]:grid-cols-2 @[900px]:items-start">
              <div className="contents @[900px]:flex @[900px]:flex-col @[900px]:gap-5">
                <div className="order-1">
                  <IdentitySection draft={draft} update={update} errors={errors} />
                </div>
                <div className="order-3">
                  <ComputerSection draft={draft} update={update} errors={errors} computer={computer} />
                </div>
                <div className="order-4">
                  <VoiceSection draft={draft} update={update} errors={errors} showVendorGroups={isAdmin} />
                </div>
                <div className="order-5">
                  <ApprovalsSection draft={draft} update={update} errors={errors} />
                </div>
              </div>
              <div className="contents @[900px]:flex @[900px]:flex-col @[900px]:gap-5">
                {isAdmin && (
                  <div className="order-2">
                    <ModelSection
                      draft={draft}
                      update={update}
                      errors={errors}
                      providers={providers}
                      policies={policies}
                      storedMode={baseline ? baselineDraft.modelMode : undefined}
                    />
                    {draft.modelMode === "policy" && !draft.modelPolicyId && policies && !policies.some((p) => p.isDefault) && (
                      <WorkspaceDefaultHint providers={providers} pinnedModel={baselineDraft.modelMode === "policy" ? baseline?.routing?.primary.model : undefined} />
                    )}
                  </div>
                )}
                <div className="order-4">
                  <MessagingSection
                    draft={draft}
                    update={update}
                    errors={errors}
                    others={others}
                    botName={draft.name.trim() || "this bot"}
                    self={baseline ? { id: baseline.id, createdBy: baseline.createdBy, archived: baseline.archived } : { createdBy: user.id }}
                    creatorOf={creatorOf}
                    managesPeer={(b) => mayManage(b.createdBy)}
                    focusRequests={!!baseline && focusRequests}
                  />
                </div>
                {baseline && !readOnly && (
                  <section aria-labelledby={`${formId}-danger`} className="order-6 flex flex-col gap-3 rounded-panel border border-line bg-surface p-4 shell:p-5">
                    <h2 id={`${formId}-danger`} className="m-0 label-caps">
                      Archive or delete
                    </h2>
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex min-w-[220px] flex-1 flex-col gap-0.5">
                        <strong className="text-[14px] font-semibold">Archive {name}</strong>
                        <span className="text-[13px] text-subtle">
                          {name} stops answering, its routines pause and its computer shuts down with its files saved. Its chats stay.{" "}
                          {baseline.createdBy === user.id ? "You" : baseline.createdBy ? "Its creator" : "An admin"}
                          {baseline.createdBy ? " or an admin" : ""} can restore it within {RETENTION_DAYS} days; after that it's deleted for good.
                        </span>
                      </div>
                      <Button
                        icon={<Icon.Archive size={16} />}
                        loading={archive.isPending || pendingLifecycle?.action === "archive"}
                        disabled={!!pendingLifecycle}
                        onClick={() => (unsaved ? setConfirmArchive(true) : archive.mutate(baseline))}
                      >
                        Archive {name}
                      </Button>
                    </div>
                    <div role="separator" className="h-px bg-line" />
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex min-w-[220px] flex-1 flex-col gap-0.5">
                        <strong className="text-[14px] font-semibold">Delete permanently</strong>
                        <span className="text-[13px] text-subtle">
                          {deleteSummary(name, computer)} Chats with {name} stay readable. This can't be undone.
                        </span>
                      </div>
                      <Button variant="danger" onClick={() => setConfirmDelete(true)}>
                        Delete {name}…
                      </Button>
                    </div>
                  </section>
                )}
                {archived && (
                  <div className="order-6">
                    <WhileArchived bot={archived} computer={computer} />
                  </div>
                )}
              </div>
            </div>
          </fieldset>
          {baseline && (
            <details className="self-start text-[12px] text-subtle">
              <summary className="cursor-pointer">Bot ID</summary>
              <Mono>{baseline.id}</Mono>
            </details>
          )}
        </form>
      </div>

      <DeleteBotDialog
        bot={baseline}
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onDeleted={() => {
          leaving.current = true;
          void navigate({ to: "/chats" });
        }}
      />

      <Dialog
        open={confirmArchive}
        onClose={() => setConfirmArchive(false)}
        title="Discard your changes and archive?"
        description={`Your unsaved changes to ${name} will be lost.`}
        footer={
          <>
            <Button onClick={() => setConfirmArchive(false)}>Keep editing</Button>
            <Button
              variant="danger"
              disabled={!!pendingLifecycle || saveSending}
              onClick={() => {
                if (!baseline || pendingLifecycle || saveSending) return;
                setConfirmArchive(false);
                discard();
                setInstructionsDraft((n) => n + 1);
                archive.mutate(baseline);
              }}
            >
              Discard and archive
            </Button>
          </>
        }
      >
        <p className="m-0 text-[14px]">An archived bot can't be changed. Save first if you want to keep them, then archive it.</p>
      </Dialog>

      {dialog}
    </main>
  );
}

/** The first sentence about deleting, with the size of the saved files when it is known. */
function deleteSummary(name: string, computer: Computer | undefined): string {
  const size = savedBytes(computer);
  if (size !== undefined) return `Erases its computer and ${bytes(size)} of saved files now, and the routines that use ${name} stop for good.`;
  return `Erases its computer and saved files now, and the routines that use ${name} stop for good.`;
}

/** The direct chat with an archived bot, if the viewer has one. Archived bots can't start new chats. */
function OpenChatLink({ bot }: { bot: Bot }) {
  const chat = useArchivedChat(bot);
  if (chat.state === "loading") {
    return (
      <Button icon={<Icon.Chats size={16} />} loading>
        Open chat
      </Button>
    );
  }
  if (chat.state === "error") {
    return (
      <span className="inline-flex items-center gap-2">
        <span role="alert" className="text-[12px] text-danger">
          {chat.message}
        </span>
        <Button icon={<Icon.Chats size={16} />} onClick={chat.retry}>
          Try again
        </Button>
      </span>
    );
  }
  if (chat.state === "more") {
    return (
      <span className="inline-flex items-center gap-2">
        <span className="text-[12px] text-subtle">Not in your latest {chat.searched.toLocaleString("en")} chats.</span>
        <Button icon={<Icon.Chats size={16} />} onClick={chat.more}>
          Look further
        </Button>
      </span>
    );
  }
  if (chat.state === "none") return <span className="text-[12px] text-subtle">You have no chat with {bot.name}.</span>;
  return (
    <Link
      to="/chats/$conversationId"
      params={{ conversationId: chat.id }}
      className="inline-flex h-9 items-center gap-1.5 rounded-control border border-line bg-surface px-3 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline"
    >
      <Icon.Chats size={16} />
      Open chat
    </Link>
  );
}

/** Routines the viewer can see that the archive paused. Members see only their own. */
function usePausedRoutines(botId: string) {
  const routines = useQuery({ queryKey: qk.routines.list, queryFn: api.routines.list, retry: false });
  return routines.data ? routines.data.items.filter((r) => r.botId === botId && r.pausedByArchive) : undefined;
}

/** "Archived 3 days ago by you", when it goes for good, and Restore / Delete now for those who may. */
function ArchivedBanner({ bot, canManage, computer, onDelete }: { bot: Bot; canManage: boolean; computer?: Computer; onDelete: () => void }) {
  const { user, isAdmin } = useViewer();
  const { restore } = useBotArchive();
  const pending = useBotLifecycle(bot.id);
  const now = useNow(60_000);
  const paused = usePausedRoutines(bot.id);
  // Members see only their own routines, so they get no count.
  const gains = [
    hasSavedFiles(computer) && "brings back its saved files",
    isAdmin && paused
      ? paused.length > 0 && `starts its ${paused.length === 1 ? "1 paused routine" : `${paused.length} paused routines`} again`
      : "starts the routines it paused again",
  ].filter((x): x is string => !!x);
  const restoring = gains.length ? `Restoring ${gains.join(" and ")}.` : "";
  return (
    <section aria-label={`${bot.name} is archived`} className="flex flex-wrap items-center gap-4 rounded-panel border border-line bg-surface px-5 py-4">
      <Icon.Archive size={22} strokeWidth={1.8} className="shrink-0 text-subtle" />
      <div className="flex min-w-[240px] flex-[1_1_320px] flex-col gap-0.5">
        <strong className="text-[15px] font-semibold">
          Archived {agoLabel(bot.archived!.at, now)} by {archiverName(bot, user.id)}
        </strong>
        <span className="text-[13px] text-subtle">
          {bot.name} is deleted for good on {purgeDate(bot, true)} unless it's restored.{" "}
          {canManage ? restoring : restoreHint(bot)}
        </span>
      </div>
      {canManage && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            icon={<Icon.Restore size={16} />}
            loading={restore.isPending || pending?.action === "restore"}
            disabled={!!pending}
            onClick={() => restore.mutate({ bot })}
          >
            Restore {bot.name}
          </Button>
          <Button variant="danger" onClick={onDelete}>
            Delete now…
          </Button>
        </div>
      )}
    </section>
  );
}

/** What is stopped while a bot is archived. */
function WhileArchived({ bot, computer }: { bot: Bot; computer?: Computer }) {
  const paused = usePausedRoutines(bot.id);
  const size = savedBytes(computer);
  const hasComputer = !!computer || bot.computer.enabled;
  return (
    <section aria-label="While it's archived" className="flex flex-col gap-3 rounded-panel border border-line bg-surface p-4 shell:p-5">
      <h2 className="m-0 label-caps">While it's archived</h2>
      <ul className="m-0 flex flex-col gap-1.5 pl-[18px] text-[13px]">
        <li>
          {!hasComputer
            ? "It has no computer, so nothing is kept for it."
            : hasSavedFiles(computer)
              ? `Its computer is stopped. Its files are kept${size !== undefined ? ` (${bytes(size)})` : ""} and count toward storage.`
              : "Its computer is stopped. It has no saved files."}
        </li>
        <li>
          {paused && paused.length > 0 ? (
            <>
              {paused.length === 1 ? "Its routine " : "Its routines "}
              {paused.map((r, i) => (
                <span key={r.id}>
                  {i > 0 && (i === paused.length - 1 ? " and " : ", ")}
                  <strong className="font-semibold">{r.name}</strong>
                </span>
              ))}
              {paused.length === 1 ? " is paused." : " are paused."}
            </>
          ) : (
            "Its routines are paused."
          )}{" "}
          Webhooks that send to {bot.name} answer that the bot is archived.
        </li>
        <li>Other bots can't message it, and it doesn't answer in group chats.</li>
        <li>Chats stay readable for everyone who was in them.</li>
      </ul>
    </section>
  );
}
