import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { Routine, RoutineInput, RoutinePatch, RoutineTrigger } from "@botyard/core";
import { api, errorMessage, type List } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Dialog, ErrorState, Field, Icon, Input, ListSkeleton, PageHeader, Pill, SectionLabel, Select, Switch, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useUnsavedChanges } from "../settings/useUnsavedChanges.tsx";
import { useBotMap } from "../computers/hooks.ts";
import { BackToList } from "./AutomationColumn.tsx";
import { CronField, type CronValidity } from "./CronField.tsx";
import { createKeys, createRoutine } from "./createRoutine.ts";
import { browserTimeZone, updateRoutine, useRoutineDetail } from "./model.ts";
import { OthersItemNote, useOwnership } from "./ownership.tsx";
import { RunHistory } from "./RunHistory.tsx";
import { activeBots } from "../bots/archive.tsx";

type TriggerType = RoutineTrigger["type"];

export interface RoutineDraft {
  name: string;
  botId: string;
  prompt: string;
  triggerType: TriggerType;
  cron: string;
  timezone: string;
  endpointId: string;
  enabled: boolean;
}

export function draftFrom(r: Routine | undefined, defaults: { botId?: string } = {}): RoutineDraft {
  const t = r?.trigger;
  return {
    name: r?.name ?? "",
    botId: r?.botId ?? defaults.botId ?? "",
    prompt: r?.prompt ?? "",
    triggerType: t?.type ?? "schedule",
    cron: t?.type === "schedule" ? t.cron : "0 9 * * 1-5",
    timezone: t?.type === "schedule" ? t.timezone : browserTimeZone(),
    endpointId: t?.type === "webhook" ? t.endpointId : "",
    enabled: r?.enabled ?? true,
  };
}

export function toInput(d: RoutineDraft): RoutineInput {
  const trigger: RoutineTrigger =
    d.triggerType === "schedule"
      ? { type: "schedule", cron: d.cron.trim(), timezone: d.timezone }
      : d.triggerType === "webhook"
        ? { type: "webhook", endpointId: d.endpointId }
        : { type: "manual" };
  return { name: d.name.trim(), botId: d.botId, prompt: d.prompt, trigger, enabled: d.enabled };
}

const same = (a: RoutineDraft, b: RoutineDraft) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Only what this editor changed since `base` (the routine as it loaded). Saving
 * then leaves fields someone else changed in the meantime alone, and the server
 * keeps the schedule's due time unless the trigger or switch is part of the save.
 */
export function patchFrom(base: RoutineDraft, draft: RoutineDraft): RoutinePatch {
  const before = toInput(base);
  const after = toInput(draft);
  const patch: RoutinePatch = {};
  if (after.name !== before.name) patch.name = after.name;
  if (after.botId !== before.botId) patch.botId = after.botId;
  if (after.prompt !== before.prompt) patch.prompt = after.prompt;
  if (JSON.stringify(after.trigger) !== JSON.stringify(before.trigger)) patch.trigger = after.trigger;
  if (after.enabled !== before.enabled) patch.enabled = after.enabled;
  return patch;
}

const TRIGGER_FIELDS = ["triggerType", "cron", "timezone", "endpointId"] as const;
const isTriggerField = (k: keyof RoutineDraft) => (TRIGGER_FIELDS as readonly string[]).includes(k);

/** The fields this form changed. They are laid over whatever version of the routine the form shows. */
export type RoutineEdits = Partial<RoutineDraft>;

/**
 * Records one field edit. The trigger is one value (as it is on the server), so
 * editing any part of it takes all of it from `shown`: someone else's later
 * trigger change then never mixes with this one.
 */
export function editField<K extends keyof RoutineDraft>(edits: RoutineEdits, shown: RoutineDraft, k: K, v: RoutineDraft[K]): RoutineEdits {
  const next: RoutineEdits = { ...edits, [k]: v };
  if (isTriggerField(k)) for (const t of TRIGGER_FIELDS) if (t !== k) (next as Record<string, unknown>)[t] = shown[t];
  return next;
}

/**
 * The edits still unsaved once `sent` is saved: those made while the save was in
 * flight, including ones that put a field back to its earlier value.
 */
export function editsAfterSave(edits: RoutineEdits, sent: RoutineDraft): RoutineEdits {
  const out: RoutineEdits = {};
  const changed = (k: keyof RoutineDraft) => k in edits && edits[k] !== sent[k];
  for (const k of ["name", "botId", "prompt", "enabled"] as const) if (changed(k)) (out as Record<string, unknown>)[k] = edits[k];
  if (TRIGGER_FIELDS.some(changed)) for (const t of TRIGGER_FIELDS) (out as Record<string, unknown>)[t] = edits[t];
  return out;
}

/** `promptHidden`: an admin editing someone else's routine whose instructions the server did not send. */
export function validateDraft(d: RoutineDraft, cron: CronValidity, promptHidden = false): Partial<Record<keyof RoutineDraft, string>> {
  const e: Partial<Record<keyof RoutineDraft, string>> = {};
  if (!d.name.trim()) e.name = "Give the routine a name.";
  else if (d.name.trim().length > 80) e.name = "Keep the name to 80 characters.";
  if (!d.botId) e.botId = "Pick the bot that runs it.";
  if (promptHidden) {
    // Left as it is on the server.
  } else if (!d.prompt.trim()) e.prompt = "Tell the bot what to do.";
  else if (d.prompt.length > 20_000) e.prompt = "Keep the prompt under 20,000 characters.";
  if (d.triggerType === "schedule" && cron !== "valid") e.cron = cron === "pending" ? "Still checking the schedule." : "Fix the schedule.";
  if (d.triggerType === "webhook" && !d.endpointId) e.endpointId = "Pick a webhook endpoint.";
  return e;
}

/** /routines/$routineId */
export function RoutineDetailPage() {
  const { routineId } = useParams({ strict: false }) as { routineId: string };
  const query = useRoutineDetail(routineId);
  if (query.isPending) {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title="Routine" leading={<BackToList to="/routines" label="All routines" />} />
        <ListSkeleton rows={3} />
      </main>
    );
  }
  if (query.error || !query.data) {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title="Routine" leading={<BackToList to="/routines" label="All routines" />} />
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      </main>
    );
  }
  return <RoutineEditor key={query.data.id} routine={query.data} />;
}

/** /routines/new */
export function NewRoutinePage() {
  return <RoutineEditor />;
}

export function RoutineEditor({ routine }: { routine?: Routine }) {
  const client = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { bots, byId } = useBotMap();
  const webhooks = useQuery({ queryKey: qk.webhooks.list, queryFn: api.webhooks.list });
  const [edits, setEdits] = useState<RoutineEdits>({});
  // What this form just saved, shown over `routine` until the cache moves on from that copy.
  const [justSaved, setJustSaved] = useState<{ over: Routine; values: RoutineEdits }>();
  const [cronValidity, setCronValidity] = useState<CronValidity>("pending");
  const [showErrors, setShowErrors] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const onValidity = useCallback((v: CronValidity) => setCronValidity(v), []);
  const owner = useOwnership(routine?.createdBy, !!routine);
  // An admin may get someone else's routine without its instructions; then they are left untouched.
  const promptHidden = !!routine && owner.othersItem && !routine.prompt;

  // The form shows the newest routine the cache has (someone else's saves included) with this form's edits on top.
  // A new routine defaults to the first bot once bots have loaded.
  const firstBot = activeBots(bots)[0]?.id;
  const base = useMemo(
    () => (routine ? { ...draftFrom(routine), ...(justSaved?.over === routine ? justSaved.values : {}) } : draftFrom(undefined, { botId: firstBot })),
    [routine, justSaved, firstBot],
  );
  const draft: RoutineDraft = { ...base, ...edits };

  const errors = validateDraft(draft, cronValidity, promptHidden);
  // Compared as a patch, so values the form hides (a schedule while the trigger is Manual) don't count.
  const changed = routine ? Object.keys(patchFrom(base, draft)).length > 0 : !same(draft, base);
  const dirty = !routine || changed;
  const { leaving, dialog } = useUnsavedChanges(changed, "Your unsaved routine changes will be lost.");
  const set = <K extends keyof RoutineDraft>(k: K, v: RoutineDraft[K]) => setEdits((e) => editField(e, { ...base, ...e }, k, v));
  const err = (k: keyof RoutineDraft) => (showErrors ? errors[k] : undefined);

  // One idempotency key per new-routine form, so a retry after a lost answer cannot make a second routine.
  // It lives and dies with this form: discarding the draft and leaving drops it with the draft.
  const [createKey] = useState(createKeys);
  const save = useMutation({
    // Sent now or failed now, never queued: a save paused while offline would replay on reconnect over
    // edits made since, or after the author discarded the draft and left.
    networkMode: "always",
    mutationFn: async ({ draft: sent, base: from }: { draft: RoutineDraft; base: RoutineDraft }) => {
      if (!routine) {
        const input = toInput(sent);
        return createRoutine(input, createKey.keyFor(input));
      }
      const { prompt, ...rest } = patchFrom(from, sent);
      return (await updateRoutine(client, routine.id, promptHidden || prompt === undefined ? rest : { ...rest, prompt })).saved;
    },
    onSuccess: (saved, { draft: sent, base: from }) => {
      void client.invalidateQueries({ queryKey: qk.routines.list });
      setShowErrors(false);
      if (routine) {
        // Until the cache moves past the copy shown now (to this answer, or to a re-read when another
        // answer overlapped it), show the saved values for the fields this save changed.
        const savedDraft = draftFrom(saved);
        const values: RoutineEdits = {};
        for (const k of Object.keys(savedDraft) as (keyof RoutineDraft)[]) {
          if (sent[k] !== from[k]) (values as Record<string, unknown>)[k] = savedDraft[k];
        }
        setJustSaved({ over: routine, values });
        // Edits made while the save was in flight stay in the form.
        setEdits((current) => editsAfterSave(current, sent));
      }
    },
    onError: (error, { draft: sent }) => createKey.failed(error, toInput(sent)),
  });
  const run = useMutation({
    mutationFn: () => api.routines.run(routine!.id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.routines.runs(routine!.id) });
      toast.success("Run queued.");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: () => api.routines.remove(routine!.id),
    onSuccess: () => {
      client.removeQueries({ queryKey: qk.routines.detail(routine!.id) });
      client.setQueryData<List<Routine>>(qk.routines.list, (list) => list && ({ ...list, items: list.items.filter((item) => item.id !== routine!.id) }));
      void client.invalidateQueries({ queryKey: qk.routines.list });
      toast.success(`Deleted “${routine!.name}”.`);
      leaving.current = true;
      void navigate({ to: "/routines" });
    },
  });

  const submit = () => {
    setShowErrors(true);
    if (Object.keys(errors).length === 0) {
      // Per-call callbacks: TanStack drops them once this editor has unmounted, so a save that answers after
      // the author left neither toasts nor pulls them back to the routine.
      save.mutate({ draft, base }, {
        onSuccess: (saved) => {
          if (routine) {
            toast.success("Routine saved.");
            return;
          }
          toast.success("Routine created.");
          leaving.current = true;
          void navigate({ to: "/routines/$routineId", params: { routineId: saved.id } });
        },
      });
    }
  };
  const bot = byId.get(draft.botId);
  const endpoints = webhooks.data?.items ?? [];
  const endpoint = endpoints.find((w) => w.id === draft.endpointId);

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-ground">
      <PageHeader
        title={routine ? routine.name : "New routine"}
        subtitle={bot ? `Runs as ${bot.name}` : "Pick a bot to run it"}
        leading={<BackToList to="/routines" label="All routines" />}
        className="flex-wrap"
        actions={
          <>
            {routine && (
              <Pill tone={routine.enabled ? "ready" : "idle"} dot={routine.enabled ? true : "hollow"} className="max-shell:hidden">
                {routine.enabled ? "Enabled" : "Paused"}
              </Pill>
            )}
            {routine && (
              <Button icon={<Icon.Play size={14} />} loading={run.isPending} onClick={() => run.mutate()}>
                <span className="max-shell:sr-only">Run now</span>
              </Button>
            )}
            <ActionHint reason={!dirty && "No changes"}>
              <Button variant="primary" loading={save.isPending} disabled={!dirty} onClick={submit}>
                {routine ? "Save" : "Create"}
              </Button>
            </ActionHint>
          </>
        }
      />
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="grid w-full max-w-[1120px] grid-cols-1 items-start gap-5 p-4 shell:p-6 min-[1100px]:grid-cols-2"
      >
        {routine && owner.othersItem && (
          <div className="min-[1100px]:col-span-2">
            <OthersItemNote creator={owner.creator} kind="routine" />
          </div>
        )}
        <Panel title="Prompt">
          <Field label="Name" error={err("name")}>
            {({ id, describedBy, invalid }) => (
              <Input id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} maxLength={80} value={draft.name} placeholder="Morning brief" onChange={(e) => set("name", e.target.value)} />
            )}
          </Field>
          <Field label="Bot" error={err("botId")}>
            {({ id, describedBy, invalid }) => (
              <Select id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.botId} onChange={(e) => set("botId", e.target.value)}>
                {!draft.botId && <option value="">Pick a bot</option>}
                {routine && !byId.has(routine.botId) && <option value={routine.botId}>Deleted bot</option>}
                {activeBots(bots, [routine?.botId, draft.botId]).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.archived ? " (archived)" : b.role ? ` · ${b.role}` : ""}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field
            label="What the bot should do"
            error={err("prompt")}
            hint={
              <>
                When a webhook starts the run, <code className="font-mono">{"{{payload}}"}</code> expands to the request body and{" "}
                <code className="font-mono">{"{{payload.path}}"}</code> to one field of it, e.g. <code className="font-mono">{"{{payload.release.tag_name}}"}</code>.
              </>
            }
          >
            {({ id, describedBy, invalid }) =>
              promptHidden ? (
                <p id={id} className="m-0 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px] text-subtle">
                  Only {owner.creator} can read what this routine tells the bot. Saving here leaves it unchanged.
                </p>
              ) : (
                <Textarea id={id} rows={9} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.prompt} onChange={(e) => set("prompt", e.target.value)} />
              )
            }
          </Field>
        </Panel>

        <Panel title="Trigger">
          <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
            <legend className="sr-only">Trigger type</legend>
            {(
              [
                ["schedule", "Schedule"],
                ["webhook", "Webhook"],
                ["manual", "Manual"],
              ] as const
            ).map(([k, label]) => (
              <label
                key={k}
                className={cn(
                  "flex h-9 cursor-pointer items-center gap-2 rounded-control border px-3 text-[13px] touch-target",
                  draft.triggerType === k ? "border-accent bg-sunken font-medium" : "border-line",
                )}
              >
                <input type="radio" name="trigger" className="accent-(--accent)" checked={draft.triggerType === k} onChange={() => set("triggerType", k)} />
                {label}
              </label>
            ))}
          </fieldset>
          {draft.triggerType === "schedule" && (
            <CronField
              cron={draft.cron}
              timezone={draft.timezone}
              showErrors={showErrors}
              onValidity={onValidity}
              onChange={({ cron, timezone }) => setEdits((e) => ({ ...editField(e, { ...base, ...e }, "cron", cron), timezone }))}
            />
          )}
          {draft.triggerType === "webhook" && (
            <div className="flex flex-col gap-3">
              <Field label="Endpoint" error={err("endpointId")}>
                {({ id, describedBy, invalid }) => (
                  <Select id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.endpointId} onChange={(e) => set("endpointId", e.target.value)}>
                    <option value="">{endpoints.length ? "Pick an endpoint" : "No endpoints yet"}</option>
                    {endpoints.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              {endpoint && routine && (endpoint.target.type !== "routine" || endpoint.target.routineId !== routine.id) && (
                <RetargetNote endpointId={endpoint.id} endpointName={endpoint.name} routineId={routine.id} />
              )}
              {endpoint && !routine && <p className="m-0 text-[12px] text-subtle">After you create the routine, point the endpoint's target at it so deliveries run it.</p>}
              <Link to="/webhooks/new" className="self-start text-[13px]">
                New webhook endpoint
              </Link>
            </div>
          )}
          {draft.triggerType === "manual" && <p className="m-0 text-[13px] text-subtle">It runs only when you press Run now (or something calls its run endpoint).</p>}
          <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
            <span className="flex flex-col">
              <span className="text-[13px] font-medium">Enabled</span>
              <span className="text-[12px] text-subtle">A paused routine keeps its settings but is not run by its schedule or webhook.</span>
            </span>
            <Switch aria-label="Enabled" checked={draft.enabled} onChange={(v) => set("enabled", v)} />
          </div>
        </Panel>

        {(save.error || (showErrors && Object.keys(errors).length > 0 && !(Object.keys(errors).length === 1 && errors.cron && cronValidity === "pending"))) && (
          <p role="alert" className="m-0 text-[13px] text-danger min-[1100px]:col-span-2">
            {save.error ? errorMessage(save.error) : "Fix the highlighted fields to save."}
          </p>
        )}

        {routine && (
          <>
            <div className="min-[1100px]:col-span-2">
              <RunHistory routineId={routine.id} othersItem={owner.othersItem} />
            </div>
            <div className="flex justify-end min-[1100px]:col-span-2">
              <Button variant="danger" onClick={() => setConfirmDelete(true)}>
                Delete routine
              </Button>
            </div>
          </>
        )}
      </form>
      {routine && (
        <Dialog
          open={confirmDelete}
          onClose={() => setConfirmDelete(false)}
          title={`Delete “${routine.name}”?`}
          description="Its schedule stops and its run history is no longer shown. Conversations from past runs are kept, under Run conversations in the routine list."
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
                Cancel
              </Button>
              <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          {remove.error ? <p role="alert" className="m-0 text-[13px] text-danger">{errorMessage(remove.error)}</p> : <p className="m-0 text-[13px]">This can't be undone.</p>}
        </Dialog>
      )}
      {dialog}
    </main>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4 rounded-panel border border-line bg-surface p-5 max-shell:p-4" aria-label={title}>
      <SectionLabel>{title}</SectionLabel>
      {children}
    </section>
  );
}

function RetargetNote({ endpointId, endpointName, routineId }: { endpointId: string; endpointName: string; routineId: string }) {
  const client = useQueryClient();
  const toast = useToast();
  const retarget = useMutation({
    mutationFn: () => api.webhooks.update(endpointId, { target: { type: "routine", routineId } }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: qk.webhooks.all });
      toast.success(`“${endpointName}” now runs this routine.`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <div className="flex flex-col items-start gap-2 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px]">
      <span>“{endpointName}” sends its deliveries somewhere else. Deliveries run this routine only when the endpoint's target is this routine.</span>
      <Button size="sm" loading={retarget.isPending} onClick={() => retarget.mutate()}>
        Point it at this routine
      </Button>
    </div>
  );
}
