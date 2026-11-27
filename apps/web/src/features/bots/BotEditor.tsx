import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Bot, BotPatch, Computer, ModelPolicy, PublicProvider } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotAvatar, Button, Dialog, ErrorState, Icon, IconButton, ListSkeleton, Mono, PageHeader, useToast } from "../../ui/index.ts";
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
  const { botId } = useParams({ from: "/chats/bots/$botId" });
  return <EditorLoader key={botId} botId={botId} />;
}

export function NewBotPage() {
  return <EditorLoader key="new" />;
}

function EditorLoader({ botId }: { botId?: string }) {
  const { isAdmin } = useViewer();
  const { bot, providers, bots, computers, policies, required } = useEditorData(botId, isAdmin);
  const failed = required.find((q) => q.error);
  if (failed) {
    const notFound = failed.error instanceof ApiError && failed.error.isNotFound && failed === bot;
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title={botId ? "Bot" : "New chat"} leading={<BackToList />} />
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
        <PageHeader title={botId ? "Bot" : "New chat"} leading={<BackToList />} />
        <ListSkeleton rows={6} label="Loading bot" />
      </main>
    );
  }
  const computer = botId ? computers.data?.items.find((c) => c.botId === botId) : undefined;
  return <BotEditor bot={bot.data} providers={providers.data?.items ?? []} policies={policies.data?.items} bots={bots.data!.items} computer={computer} />;
}

function BackToList() {
  return (
    <Link to="/chats" aria-label="Back to chats" className="-ml-2 flex size-11 items-center justify-center rounded-control text-ink hover:bg-sunken shell:hidden">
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
}

export function BotEditor({ bot, providers, policies, bots, computer }: BotEditorProps) {
  const { isAdmin, mayManage, user } = useViewer();
  // Only admins can list people; members see other people's bots without their creator's name.
  const people = useQuery({ queryKey: qk.users.list, queryFn: api.users.list, enabled: isAdmin, retry: false, staleTime: 60_000 });
  const creatorOf = (id: string) => {
    if (id === user.id) return "Your bot";
    const person = people.data?.items.find((u) => u.id === id)?.name;
    return person ? `${person}'s bot` : undefined;
  };
  // Everyone may chat with any bot; changing or deleting it needs its creator or an admin (403 `not_owner` otherwise).
  const readOnly = !!bot && !mayManage(bot.createdBy);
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
          void navigate({ to: "/chats/bots/$botId", params: { botId: saved.id } });
        }
        return;
      }
      setBaseline(saved);
      setDraft(toDraft(saved));
      toast.success("Saved.");
    },
    onError: (err) => setSaveError(serverError(err)),
  });

  const remove = useMutation({
    mutationFn: () => api.bots.remove(baseline!.id),
    onSuccess: () => {
      client.removeQueries({ queryKey: qk.bots.detail(baseline!.id) });
      void client.invalidateQueries({ queryKey: qk.bots.all });
      void client.invalidateQueries({ queryKey: qk.conversations.all });
      toast.success(`${baseline!.name} deleted.`);
      leaving.current = true;
      void navigate({ to: "/chats" });
    },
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

  const name = baseline?.name ?? "";
  const problemCount = submitted ? Object.keys(clientErrors).length : 0;
  const others = bots.filter((b) => b.id !== baseline?.id);

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={
          <>
            <BackToList />
            <BotAvatar color={draft.color} glyph={draft.glyph} />
          </>
        }
        title={baseline ? (readOnly ? name : `Edit ${name}`) : "New chat"}
        subtitle={baseline ? <Mono>{baseline.id}</Mono> : "Not saved yet"}
        actions={
          <>
            {dirty && <span className="hidden text-[12px] text-subtle wide:inline">Unsaved changes</span>}
            {baseline && (
              <IconButton label={`Chat with ${name}`} variant="secondary" disabled={message.isPending} onClick={() => message.mutate()} className="shell:hidden">
                <Icon.Chats size={16} />
              </IconButton>
            )}
            {baseline && (
              <Button icon={<Icon.Chats size={16} />} loading={message.isPending} onClick={() => message.mutate()} className="max-shell:hidden">
                Open chat
              </Button>
            )}
            {dirty && baseline && !readOnly && (
              <Button onClick={discard} className="max-shell:hidden">
                Discard
              </Button>
            )}
            {!readOnly && (
              <Button type="submit" form={formId} variant="primary" loading={save.isPending} disabled={!!baseline && !dirty}>
                {baseline ? "Save" : "Create"}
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
          aria-label={baseline ? (readOnly ? name : `Edit ${name}`) : "New chat"}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className="mx-auto flex w-full max-w-[1120px] flex-col gap-4 p-4 shell:gap-5 shell:p-6"
        >
          {readOnly && (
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
              Each chat is its own bot. Give it a name; when you create it, its chat opens and it asks what you need. You don&rsquo;t write a prompt.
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
                  <MessagingSection
                    draft={draft}
                    update={update}
                    errors={errors}
                    others={others}
                    botName={draft.name.trim() || "this bot"}
                    self={baseline ? { id: baseline.id, createdBy: baseline.createdBy } : { createdBy: user.id }}
                    creatorOf={creatorOf}
                  />
                </div>
                {baseline && !readOnly && (
                  <section aria-labelledby={`${formId}-danger`} className="order-6 flex flex-col gap-3 rounded-panel border border-line bg-surface p-4 shell:p-5">
                    <h2 id={`${formId}-danger`} className="m-0 label-caps">
                      Delete
                    </h2>
                    <p className="m-0 text-[13px] text-subtle">
                      Removes {name} from the workspace for everyone. Your chat with it stays readable; routines and webhooks that use it stop working.
                    </p>
                    <Button variant="danger" className="self-start" onClick={() => setConfirmDelete(true)}>
                      Delete {name}
                    </Button>
                  </section>
                )}
              </div>
            </div>
          </fieldset>
        </form>
      </div>

      <Dialog
        open={confirmDelete}
        onClose={() => {
          setConfirmDelete(false);
          remove.reset();
        }}
        title={`Delete ${name}?`}
        description="This can't be undone."
        footer={
          <>
            <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>
              Delete bot
            </Button>
          </>
        }
      >
        <p className="m-0 text-[14px]">
          {name} will be removed from everyone&rsquo;s chat list and can no longer be messaged. Existing chats with it stay readable.
        </p>
        {remove.error && (
          <p role="alert" className="m-0 mt-3 text-[13px] text-danger">
            {errorMessage(remove.error)}
          </p>
        )}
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
