import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { ApprovalMode, ApprovalTimeoutAction, Routine, RoutineInput, RoutineOverlapPolicy, RoutinePatch, RoutineTrigger } from "@botyard/core";
import { DEFAULT_APPROVAL_TTL_SECONDS, MAX_APPROVAL_TTL_SECONDS, MIN_APPROVAL_TTL_SECONDS } from "@botyard/core/rules";
import { DurationInput } from "../../ui/DurationInput.tsx";
import { ApiError, api, errorMessage, type List } from "../../lib/api.ts";
import { clockTime } from "../../lib/format.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Dialog, Field, Icon, Input, PageHeader, Pill, SectionLabel, Select, Switch, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useUnsavedChanges } from "../settings/useUnsavedChanges.tsx";
import { useBotMap } from "../computers/hooks.ts";
import { BackToList } from "./AutomationColumn.tsx";
import { CronField, type CronValidity } from "./CronField.tsx";
import { DetailQueryState } from "./DetailQueryState.tsx";
import { createKeys, createRoutine } from "./createRoutine.ts";
import { saveScope, useSaveGuard } from "./saveGuard.ts";
import { browserTimeZone, newIdempotencyKey, outcomeUnknown, runRoutineNow, unconfirmedRuns, updateRoutine, useRoutineDetail, useUnconfirmedRuns, type RunPress } from "./model.ts";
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
  approvalMode: ApprovalMode;
  approvalTtlSeconds: number;
  approvalTimeoutAction: ApprovalTimeoutAction;
  overlapPolicy: RoutineOverlapPolicy;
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
    approvalMode: r?.approvalMode ?? "pause",
    approvalTtlSeconds: r?.approvalTtlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS,
    approvalTimeoutAction: r?.approvalTimeoutAction ?? "fail",
    overlapPolicy: r?.overlapPolicy ?? "skip",
  };
}

const validApprovalTtl = (n: number) =>
  Number.isInteger(n) && n >= MIN_APPROVAL_TTL_SECONDS && n <= MAX_APPROVAL_TTL_SECONDS;

export function toInput(d: RoutineDraft): RoutineInput {
  const trigger: RoutineTrigger =
    d.triggerType === "schedule"
      ? { type: "schedule", cron: d.cron.trim(), timezone: d.timezone }
      : d.triggerType === "webhook"
        ? { type: "webhook", endpointId: d.endpointId }
        : { type: "manual" };
  return {
    name: d.name.trim(),
    botId: d.botId,
    prompt: d.prompt,
    trigger,
    enabled: d.enabled,
    approvalMode: d.approvalMode,
    approvalTtlSeconds: d.approvalMode === "pause" || validApprovalTtl(d.approvalTtlSeconds) ? d.approvalTtlSeconds : DEFAULT_APPROVAL_TTL_SECONDS,
    approvalTimeoutAction: d.approvalTimeoutAction,
    overlapPolicy: d.overlapPolicy,
  };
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
  if (after.approvalMode !== before.approvalMode) patch.approvalMode = after.approvalMode;
  if (after.approvalMode === "pause" && after.approvalTtlSeconds !== before.approvalTtlSeconds) patch.approvalTtlSeconds = after.approvalTtlSeconds;
  if (after.approvalTimeoutAction !== before.approvalTimeoutAction) patch.approvalTimeoutAction = after.approvalTimeoutAction;
  if (after.overlapPolicy !== before.overlapPolicy) patch.overlapPolicy = after.overlapPolicy;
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
  for (const k of ["name", "botId", "prompt", "enabled", "approvalMode", "approvalTtlSeconds", "approvalTimeoutAction", "overlapPolicy"] as const) {
    if (changed(k)) (out as Record<string, unknown>)[k] = edits[k];
  }
  if (TRIGGER_FIELDS.some(changed)) for (const t of TRIGGER_FIELDS) (out as Record<string, unknown>)[t] = edits[t];
  return out;
}

/**
 * Whether Run now would run what the form shows: the saved routine with the
 * same bot, prompt and trigger. Fields of a trigger type that is not selected,
 * and `enabled` (manual runs ignore it), do not count.
 */
const runsAsShown = (a: RoutineDraft, b: RoutineDraft) => {
  const strip = (d: RoutineDraft) => {
    const { enabled: _enabled, ...input } = toInput(d);
    return JSON.stringify(input);
  };
  return strip(a) === strip(b);
};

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
  if (d.approvalMode === "pause" && !validApprovalTtl(d.approvalTtlSeconds)) {
    e.approvalTtlSeconds = "Enter a time from 5 minutes to 7 days.";
  }
  return e;
}

/** /routines/$routineId */
export function RoutineDetailPage() {
  const { routineId } = useParams({ strict: false }) as { routineId: string };
  // useRoutineDetail keeps the cached routine from going backwards; DetailQueryState keeps the editor
  // (and its unsaved edits) through a failed background refresh.
  const query = useRoutineDetail(routineId);
  return (
    <DetailQueryState query={query} title="Routine" back={{ to: "/routines", label: "All routines" }} noun="routine">
      {(routine) => <RoutineEditor key={routine.id} routine={routine} />}
    </DetailQueryState>
  );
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
  const runHintId = useId();
  const { leaving, dialog } = useUnsavedChanges(changed, "Your unsaved routine changes will be lost.");
  const set = <K extends keyof RoutineDraft>(k: K, v: RoutineDraft[K]) => setEdits((e) => editField(e, { ...base, ...e }, k, v));
  const err = (k: keyof RoutineDraft) => (showErrors ? errors[k] : undefined);

  // Save, Run now and Delete are sent at once, also offline: one held back until the
  // connection returns would happen later than the person thinks it did.
  // One idempotency key per new-routine form, so a retry after a lost answer cannot make a second routine.
  // It lives and dies with this form: discarding the draft and leaving drops it with the draft.
  const [createKey] = useState(createKeys);
  const guard = useSaveGuard();
  const save = useMutation({
    // Sent now or failed now, never queued: a save paused while offline would replay on reconnect over
    // edits made since, or after the author discarded the draft and left.
    networkMode: "always",
    scope: saveScope("routine", routine?.id),
    mutationFn: async ({ draft: sent, edits: mine, press }: { draft: RoutineDraft; edits: RoutineEdits; press: number }) => {
      guard.check(press);
      if (!routine) {
        const input = toInput(sent);
        return createRoutine(input, createKey.keyFor(input));
      }
      // Diffed now, when it is sent, against the routine as the cache has it: for a save that waited its
      // turn, that is the answer of the save ahead of it, not the copy shown when it was pressed. An edit
      // that put a field back to its value from before that save is then still sent.
      const now = draftFrom(client.getQueryData<Routine>(qk.routines.detail(routine.id)) ?? routine);
      const { prompt, ...rest } = patchFrom(now, { ...now, ...mine });
      return (await updateRoutine(client, routine.id, promptHidden || prompt === undefined ? rest : { ...rest, prompt })).saved;
    },
    onSuccess: (saved, { draft: sent, edits: mine }) => {
      void client.invalidateQueries({ queryKey: qk.routines.list });
      setShowErrors(false);
      if (routine) {
        // Until the cache moves past the copy shown now (to this answer, or to a re-read when another
        // answer overlapped it), show the saved values for the fields this save carried.
        const savedDraft = draftFrom(saved);
        const values: RoutineEdits = {};
        for (const k of Object.keys(mine) as (keyof RoutineDraft)[]) (values as Record<string, unknown>)[k] = savedDraft[k];
        setJustSaved({ over: routine, values });
        // Edits made while the save was in flight stay in the form.
        setEdits((current) => editsAfterSave(current, sent));
      }
    },
    onError: (error, { draft: sent }) => {
      guard.failed();
      createKey.failed(error, toInput(sent));
    },
  });
  // Presses of Run now whose outcome is unknown (see `unconfirmedRuns`). Each keeps its
  // idempotency key and the routine version it was pressed for. Run now repeats one only
  // while that version is still the one on screen; otherwise Run now is a new run of what
  // is shown, and the earlier press stays listed so it can be checked without starting it anew.
  // A press is remembered before it is sent, so a reload or unmount while it is on its way keeps its key.
  const allUnconfirmed = useUnconfirmedRuns();
  const unconfirmed = allUnconfirmed.filter((press) => press.routineId === routine?.id);
  // The version this editor shows, while it is mounted.
  const shownVersion = useRef<number | undefined>(routine?.updatedAt);
  shownVersion.current = routine?.updatedAt;
  useEffect(() => {
    const at = shownVersion;
    return () => void (at.current = undefined);
  }, []);
  const run = useMutation({
    networkMode: "always",
    mutationFn: ({ press }: { press: RunPress; check: boolean }) => runRoutineNow(press),
    // Same variables, so automatic retries carry the same key.
    retry: (count, e) => outcomeUnknown(e) && count < 2,
    retryDelay: (count) => 500 * 2 ** count,
    onSuccess: (_run, { press, check }) => {
      unconfirmedRuns.forget(press);
      void client.invalidateQueries({ queryKey: qk.routines.runs(press.routineId) });
      // The version shown when the answer arrives: newer than the press if the routine changed meanwhile.
      // Once this editor is unmounted, what the page shows next comes from the cached detail.
      const shown = shownVersion.current ?? client.getQueryData<Routine>(qk.routines.detail(press.routineId))?.updatedAt;
      const sameVersion = press.routineUpdatedAt === shown;
      toast.success(check || !sameVersion
        ? `The run started at ${clockTime(press.at)} went through${sameVersion ? "" : ", with the version from before the routine last changed"}. It is in the run history.`
        : "Run queued.");
    },
    onError: (e, { press, check }) => {
      if (outcomeUnknown(e)) {
        unconfirmedRuns.remember(press);
        toast.error(errorMessage(e));
        return;
      }
      unconfirmedRuns.forget(press);
      const changed = e instanceof ApiError && e.code === "routine_changed";
      // The page shows an older version than the server has: load the current one.
      if (changed) void client.invalidateQueries({ queryKey: qk.routines.detail(press.routineId) });
      toast.error(changed && check
        ? `The run started at ${clockTime(press.at)} was not queued, and the routine has changed since. Press Run now to run the current version.`
        : errorMessage(e));
    },
  });
  // Run now runs the saved routine by id. While the form shows something else, or a save is
  // still on its way, it would run a version other than the one on screen.
  const runBlocked = !!routine && (save.isPending || !runsAsShown(draft, base));
  const isCurrent = (press: RunPress) => press.routineId === routine?.id && press.routineUpdatedAt === routine.updatedAt;
  const runNow = () => {
    const press = unconfirmed.find(isCurrent)
      ?? { routineId: routine!.id, routineUpdatedAt: routine!.updatedAt, key: newIdempotencyKey(), at: Date.now() };
    unconfirmedRuns.remember(press);
    run.mutate({ press, check: false });
  };
  // The press on its way now is not shown as unconfirmed until its answer is missing.
  const sending = run.isPending ? run.variables?.press.key : undefined;
  const settled = unconfirmed.filter((press) => press.key !== sending);
  const earlier = settled.filter((press) => !isCurrent(press));
  const remove = useMutation({
    networkMode: "always",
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
      const press = guard.press(!routine);
      if (press === undefined) return;
      // A save that answers after the author left neither toasts nor pulls them back to the routine.
      // (TanStack also drops per-call callbacks after unmount; `closed` does not depend on that.)
      save.mutate({ draft, edits, press }, {
        onSuccess: (saved) => {
          if (guard.closed.current) return;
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
              <Button
                icon={<Icon.Play size={14} />}
                loading={run.isPending}
                disabled={runBlocked}
                aria-describedby={runBlocked ? runHintId : undefined}
                onClick={runNow}
              >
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
        {routine && runBlocked && (
          // Full width below the header rather than under the button, so narrow headers keep their room.
          <p id={runHintId} role="status" className="m-0 text-[13px] text-subtle min-[1100px]:col-span-2">
            {save.isPending ? "Saving. Run now runs this version once it is saved." : "Save changes to run this version. Run now runs the saved routine."}
          </p>
        )}
        {routine && settled.some(isCurrent) && (
          <p role="status" className="m-0 text-[13px] text-subtle min-[1100px]:col-span-2">
            The last Run now could not be confirmed. Pressing Run now again retries it and does not start a second run.
          </p>
        )}
        {earlier.map((press) => (
          <div key={press.key} role="status" className="flex flex-wrap items-center gap-2 text-[13px] text-subtle min-[1100px]:col-span-2">
            <span className="min-w-0 flex-1">
              The run started at {clockTime(press.at)} could not be confirmed, and the routine has changed since. Run now runs the version shown here.
            </span>
            <Button size="sm" disabled={run.isPending} onClick={() => run.mutate({ press, check: true })}>
              Check earlier run
            </Button>
          </div>
        ))}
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

        <div className="min-[1100px]:col-span-2">
          <Panel title="Approvals">
            <div className="grid grid-cols-1 gap-4 min-[800px]:grid-cols-2">
              <Field label="When a tool needs approval" hint="Pause saves state and releases the bot's computer while waiting for you.">
                {({ id, describedBy }) => (
                  <Select id={id} aria-describedby={describedBy} value={draft.approvalMode} onChange={(e) => set("approvalMode", e.target.value as ApprovalMode)}>
                    <option value="pause">Pause and notify me</option>
                    <option value="deny">Deny automatically</option>
                  </Select>
                )}
              </Field>
              <Field label="If a previous run is still paused" hint="What happens when the next scheduled run fires while an earlier run is waiting.">
                {({ id, describedBy }) => (
                  <Select id={id} aria-describedby={describedBy} value={draft.overlapPolicy} onChange={(e) => set("overlapPolicy", e.target.value as RoutineOverlapPolicy)}>
                    <option value="skip">Skip the new run</option>
                    <option value="cancel_previous">Cancel the paused run and start fresh</option>
                    <option value="allow">Allow up to 5 paused runs</option>
                  </Select>
                )}
              </Field>
              {draft.approvalMode === "pause" && (
                <>
                  <Field label="Wait for approval up to" error={err("approvalTtlSeconds")} hint="After this, the timeout action below runs.">
                    {({ id, describedBy, invalid }) => (
                      <DurationInput
                        id={id}
                        describedBy={describedBy}
                        invalid={invalid}
                        units={["minutes", "hours", "days"]}
                        value={draft.approvalTtlSeconds}
                        onChange={(v) => set("approvalTtlSeconds", v)}
                      />
                    )}
                  </Field>
                  <Field label="When approval expires" hint="Choose whether an unanswered run fails or resumes with the tool denied.">
                    {({ id, describedBy }) => (
                      <Select id={id} aria-describedby={describedBy} value={draft.approvalTimeoutAction} onChange={(e) => set("approvalTimeoutAction", e.target.value as ApprovalTimeoutAction)}>
                        <option value="fail">Fail the run</option>
                        <option value="continue">Deny the tool and continue</option>
                      </Select>
                    )}
                  </Field>
                </>
              )}
            </div>
          </Panel>
        </div>

        {(save.error || (showErrors && Object.keys(errors).length > 0 && !(Object.keys(errors).length === 1 && errors.cron && cronValidity === "pending"))) && (
          <p role="alert" className="m-0 text-[13px] text-danger min-[1100px]:col-span-2">
            {save.error ? errorMessage(save.error) : "Fix the highlighted fields to save."}
          </p>
        )}

        {routine && (
          <>
            <div className="min-[1100px]:col-span-2">
              <RunHistory routineId={routine.id} othersItem={owner.othersItem} scheduleTimeZone={routine.trigger.type === "schedule" ? routine.trigger.timezone : undefined} />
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
