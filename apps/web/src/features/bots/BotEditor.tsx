import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useBlocker, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Bot, BotPatch, Computer, ModelPolicy, PublicProvider } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { bytes } from "../../lib/format.ts";
import { cn } from "../../lib/cn.ts";
import { BotAvatar, Button, Dialog, ErrorState, Icon, IconButton, ListSkeleton, Mono, PageHeader, useToast } from "../../ui/index.ts";
import { useConversations, useNow } from "../chat/hooks.ts";
import { activeBots, agoLabel, archiverName, DeleteBotDialog, hasSavedFiles, purgeDate, restoreHint, RETENTION_DAYS, savedBytes, useBotArchive } from "./archive.tsx";
import { isDirty, newDraft, serverError, toDraft, toInput, toPatch, validate, type BotDraft } from "./botForm.ts";
import { ModelSection } from "./ModelSection.tsx";
import { ApprovalsSection, ComputerSection, IdentitySection, MessagingSection, PurposeSection } from "./Sections.tsx";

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
  const { botId } = useParams({ from: "/bots/$botId" });
  return <EditorLoader key={botId} botId={botId} />;
}

/** /bots/archived/$botId: the same page, beside the archived list. */
export function ArchivedBotPage() {
  const { botId } = useParams({ from: "/bots/archived/$botId" });
  return <EditorLoader key={botId} botId={botId} archivedRoute />;
}

export function NewBotPage() {
  return <EditorLoader key="new" />;
}

function EditorLoader({ botId, archivedRoute = false }: { botId?: string; archivedRoute?: boolean }) {
  const { isAdmin } = useViewer();
  // Once the editor is up it decides when to move (it may hold unsaved changes).
  const editorShown = useRef(false);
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
  // An archived bot is shown beside the archived list, an active one beside the roster.
  if (bot.data && !!bot.data.archived !== archivedRoute && !editorShown.current) {
    return bot.data.archived ? (
      <Navigate to="/bots/archived/$botId" params={{ botId: bot.data.id }} replace />
    ) : (
      <Navigate to="/bots/$botId" params={{ botId: bot.data.id }} replace />
    );
  }
  editorShown.current = true;
  const computer = botId ? computers.data?.items.find((c) => c.botId === botId) : undefined;
  return (
    <BotEditor
      bot={bot.data}
      providers={providers.data?.items ?? []}
      policies={policies.data?.items}
      bots={bots.data!.items}
      computer={computer}
      archivedRoute={archivedRoute}
    />
  );
}

function BackToList({ archived = false }: { archived?: boolean }) {
  return (
    <Link to={archived ? "/bots/archived" : "/bots"} aria-label={archived ? "Archived bots" : "All bots"} className="-ml-2 flex size-11 items-center justify-center rounded-control text-ink hover:bg-sunken shell:hidden">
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
  /** Shown at /bots/archived/$botId. When the bot is archived or restored, the editor moves to the other address unless it holds unsaved changes. */
  archivedRoute?: boolean;
}

export function BotEditor({ bot, providers, policies, bots, computer, archivedRoute = false }: BotEditorProps) {
  const { isAdmin, mayManage, user } = useViewer();
  // Everyone may chat with any bot; changing or deleting it needs its creator or an admin (403 `not_owner` otherwise).
  const canManage = !!bot && mayManage(bot.createdBy);
  // An archived bot can't be changed (409 `archived`) until it is restored.
  const archived = bot?.archived ? bot : undefined;
  const readOnly = !!bot && (!canManage || !!archived);
  const { archive } = useBotArchive();
  const scope = { models: isAdmin };
  const client = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);

  const [baseline, setBaseline] = useState<Bot | undefined>(bot);
  const [initial] = useState<BotDraft>(() => (bot ? toDraft(bot) : newDraft(providers, bots)));
  const baselineDraft = useMemo(() => (baseline ? toDraft(baseline) : initial), [baseline, initial]);
  const [draft, setDraft] = useState<BotDraft>(baselineDraft);
  const [submitted, setSubmitted] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; field?: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [changedElsewhere, setChangedElsewhere] = useState<Bot | null>(null);

  const dirty = isDirty(baselineDraft, draft, providers, scope);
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
  const leaving = useRef(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) => dirtyRef.current && !leaving.current && current.pathname !== next.pathname,
    enableBeforeUnload: () => dirtyRef.current && !leaving.current,
    withResolver: true,
  });

  const save = useMutation({
    mutationFn: () =>
      baseline
        ? // `null` clears a model field; see BotPatchBody.
          api.bots.update(baseline.id, toPatch(baseline, draft, providers, scope) as BotPatch)
        : api.bots.create(toInput(draft, providers, scope)),
    onSuccess: async (saved) => {
      client.setQueryData(qk.bots.detail(saved.id), saved);
      void client.invalidateQueries({ queryKey: qk.bots.list });
      setSubmitted(false);
      setChangedElsewhere(null);
      if (!baseline) {
        toast.success(`${saved.name} created.`);
        leaving.current = true;
        // A new bot's first job is to ask what it is for: go straight to its chat, where it speaks first.
        try {
          const chat = await api.conversations.create({ kind: "direct", botIds: [saved.id] });
          void client.invalidateQueries({ queryKey: qk.conversations.list });
          void navigate({ to: "/chats/$conversationId", params: { conversationId: chat.id } });
        } catch {
          void navigate({ to: "/bots/$botId", params: { botId: saved.id } });
        }
        return;
      }
      setBaseline(saved);
      setDraft(toDraft(saved));
      toast.success("Saved.");
    },
    onError: (err) => setSaveError(serverError(err)),
  });

  const restart = useMutation({
    mutationFn: () => api.bots.restartSetup(baseline!.id),
    onSuccess: (saved) => {
      client.setQueryData(qk.bots.detail(saved.id), saved);
      void client.invalidateQueries({ queryKey: qk.bots.list });
      setBaseline(saved);
      toast.success(`${saved.name} will ask what it is for the next time you message it.`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const message = useMutation({
    // The server returns the existing direct chat with this bot when there is one.
    mutationFn: () => api.conversations.create({ kind: "direct", botIds: [baseline!.id] }),
    onSuccess: (c) => {
      void client.invalidateQueries({ queryKey: qk.conversations.list });
      void navigate({ to: "/chats/$conversationId", params: { conversationId: c.id } });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const submit = () => {
    setSubmitted(true);
    setSaveError(null);
    if (Object.keys(clientErrors).length) {
      // Let the error messages render, then take the user to the first one.
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus());
      return;
    }
    save.mutate();
  };

  const discard = () => {
    setDraft(changedElsewhere ? toDraft(changedElsewhere) : baselineDraft);
    if (changedElsewhere) setBaseline(changedElsewhere);
    setChangedElsewhere(null);
    setSubmitted(false);
    setSaveError(null);
  };

  // Archived (here or anywhere) or restored: move beside the matching list. With unsaved
  // changes it stays, read-only while archived, until they are discarded or it is restored.
  useEffect(() => {
    if (!bot || !!bot.archived === archivedRoute || dirty) return;
    leaving.current = true;
    void navigate(
      bot.archived
        ? { to: "/bots/archived/$botId", params: { botId: bot.id }, replace: true }
        : { to: "/bots/$botId", params: { botId: bot.id }, replace: true },
    );
  }, [bot?.archived, archivedRoute, dirty]);

  const name = baseline?.name ?? "";
  const problemCount = submitted ? Object.keys(clientErrors).length : 0;
  // Archived bots can't be messaged: offer only active ones, but keep any already allowed so they can be unticked.
  const others = activeBots(bots, draft.canMessage).filter((b) => b.id !== baseline?.id);

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={
          <>
            <BackToList archived={!!archived} />
            <BotAvatar color={draft.color} glyph={draft.glyph} className={cn(archived && "opacity-50")} />
          </>
        }
        title={baseline ? (readOnly ? name : `Edit ${name}`) : "New bot"}
        subtitle={baseline ? <Mono>{baseline.id}</Mono> : "Not saved yet"}
        actions={
          <>
            {dirty && <span className="hidden text-[12px] text-subtle wide:inline">Unsaved changes</span>}
            {archived && <OpenChatLink bot={archived} />}
            {baseline && !archived && (
              <IconButton label={`Message ${name}`} variant="secondary" disabled={message.isPending} onClick={() => message.mutate()} className="shell:hidden">
                <Icon.Chats size={16} />
              </IconButton>
            )}
            {baseline && !archived && (
              <Button icon={<Icon.Chats size={16} />} loading={message.isPending} onClick={() => message.mutate()} className="max-shell:hidden">
                Message
              </Button>
            )}
            {dirty && baseline && !readOnly && (
              <Button onClick={discard} className="max-shell:hidden">
                Discard
              </Button>
            )}
            {!readOnly && (
              <Button type="submit" form={formId} variant="primary" loading={save.isPending} disabled={!!baseline && !dirty}>
                {baseline ? "Save" : "Create bot"}
              </Button>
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
              <Button size="sm" onClick={discard}>
                Discard
              </Button>
            </div>
          )}
          {changedElsewhere && !readOnly && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-center gap-2">
                <Icon.Info size={16} className="text-accent" />
                Someone else changed this bot while you were editing. Saving keeps your version of the fields you changed.
              </span>
              <Button size="sm" onClick={discard}>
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
              <PurposeSection bot={baseline} canManage={!readOnly} showInstructions={isAdmin} onRestart={() => restart.mutate()} restarting={restart.isPending} />
            </div>
          ) : (
            <p className="m-0 mb-4 rounded-panel border border-line bg-surface px-4 py-3 text-[13px] text-subtle shell:mb-5">
              Give it a name. When you create it, it opens a chat and asks what you need; you don&rsquo;t write a prompt.
            </p>
          )}
          <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0 @container">
            <div className="flex flex-col gap-4 shell:gap-5 @[900px]:grid @[900px]:grid-cols-2 @[900px]:items-start">
              <div className="contents @[900px]:flex @[900px]:flex-col @[900px]:gap-5">
                <div className="order-1">
                  <IdentitySection draft={draft} update={update} errors={errors} />
                </div>
                <div className="order-3">
                  <ComputerSection draft={draft} update={update} errors={errors} computer={computer} />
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
                  </div>
                )}
                <div className="order-4">
                  <MessagingSection draft={draft} update={update} errors={errors} others={others} botName={draft.name.trim() || "this bot"} />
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
                        loading={archive.isPending}
                        onClick={() => (dirty ? setConfirmArchive(true) : archive.mutate(baseline))}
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
        </form>
      </div>

      <DeleteBotDialog
        bot={baseline}
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onDeleted={() => {
          leaving.current = true;
          void navigate({ to: archived ? "/bots/archived" : "/bots" });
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
              onClick={() => {
                setConfirmArchive(false);
                discard();
                if (baseline) archive.mutate(baseline);
              }}
            >
              Discard and archive
            </Button>
          </>
        }
      >
        <p className="m-0 text-[14px]">An archived bot can't be changed. Save first if you want to keep them, then archive it.</p>
      </Dialog>

      <Dialog
        open={blocker.status === "blocked"}
        onClose={() => blocker.reset?.()}
        title="Leave without saving?"
        description={baseline ? `Your changes to ${name} will be lost.` : "This bot hasn't been created yet."}
        footer={
          <>
            <Button onClick={() => blocker.reset?.()}>Keep editing</Button>
            <Button variant="danger" onClick={() => blocker.proceed?.()}>
              Discard changes
            </Button>
          </>
        }
      >
        <p className="m-0 text-[14px]">Save first if you want to keep them.</p>
      </Dialog>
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
  const chats = useConversations();
  const chat = chats.data?.items.find((c) => c.kind === "direct" && c.botIds[0] === bot.id);
  if (!chat) return null;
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
          <Button variant="primary" icon={<Icon.Restore size={16} />} loading={restore.isPending} onClick={() => restore.mutate({ bot })}>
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
