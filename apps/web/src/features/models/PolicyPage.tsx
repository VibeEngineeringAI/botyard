import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelPolicy, ModelPolicyPatch, ModelProfile } from "@botyard/core";
import { api, ApiError, errorMessage, request } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Dialog, ErrorState, Field, Icon, IconButton, Input, ListSkeleton, Menu, PageHeader, Pill, Tabs, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useUnsavedChanges } from "../settings/useUnsavedChanges.tsx";
import { usePolicies, usePolicy, useProfiles } from "./hooks.ts";
import { effectivePolicy, normalizeTasks, withPolicy } from "./logic.ts";
import { conflictLabel, conflictValue, mergeDrafts, pick, policyPatch, toDraft, type Conflict, type Draft } from "./merge.ts";
import { BackToModels } from "./ModelsLayout.tsx";
import { PolicyMatrix } from "./PolicyMatrix.tsx";
import { PreviewPanel } from "./PreviewPanel.tsx";
import { CompactionForm, ComplexityForm, FieldResets, ReviewForm } from "./SettingsForms.tsx";
import { hasPerTaskChoices, SimplePolicyForm } from "./SimplePolicyForm.tsx";

export function PolicyRoute() {
  const { policyId } = useParams({ from: "/models/policies/$policyId" });
  return <PolicyLoader key={policyId} id={policyId} />;
}

export function PolicyLoader({ id }: { id: string }) {
  const policy = usePolicy(id);
  const profiles = useProfiles();
  // A failed background refresh keeps the last data; only a first load that failed replaces the editor,
  // so a passing network error never throws away unsaved edits.
  if ((policy.error && !policy.data) || (profiles.error && !profiles.data)) {
    const err = (policy.data ? undefined : policy.error) ?? profiles.error;
    const missing = err instanceof ApiError && err.isNotFound && !policy.data;
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title="Policy" leading={<BackToModels />} />
        <ErrorState
          title={missing ? "This policy doesn't exist" : "Couldn't load this policy"}
          message={missing ? "It may have been deleted. Pick another from the list." : errorMessage(err)}
          onRetry={missing ? undefined : () => void Promise.all([policy.refetch(), profiles.refetch()])}
        />
      </main>
    );
  }
  if (!policy.data || !profiles.data) {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title="Policy" leading={<BackToModels />} />
        <ListSkeleton rows={6} label="Loading policy" />
      </main>
    );
  }
  return <PolicyEditor policy={policy.data} />;
}

type TabKey = "models" | "complexity" | "compaction" | "review" | "try";

/** PATCH that the server refuses with 412 if the policy is no longer the version `base` read. */
const savePolicyIfUnchanged = (base: ModelPolicy, patch: ModelPolicyPatch) =>
  request<ModelPolicy>("PATCH", `/api/models/policies/${encodeURIComponent(base.id)}`, { query: { ifUpdatedAt: base.updatedAt }, body: patch });

type SaveOutcome = { kind: "saved"; saved: ModelPolicy; submitted: Draft } | { kind: "conflict"; latest: ModelPolicy };

const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);

export function PolicyEditor({ policy, initialTab = "models", initialEditor }: { policy: ModelPolicy; initialTab?: TabKey; initialEditor?: EditorMode }) {
  const client = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const profiles = useProfiles();
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const policies = usePolicies();
  const profileMap = useMemo(() => new Map((profiles.data?.items ?? []).map((p) => [p.id, p])), [profiles.data]);

  // The newest server version seen, and the admin's edits on top of it. Refs mirror both so async
  // handlers (a save resolving, a rename) rebase onto what is current, not what their closure saw.
  const [baseline, setBaselineState] = useState(policy);
  const [draft, setDraftState] = useState<Draft>(() => toDraft(policy));
  const baselineRef = useRef(baseline);
  const draftRef = useRef(draft);
  const setBaseline = (p: ModelPolicy) => {
    baselineRef.current = p;
    setBaselineState(p);
  };
  const setDraft = (d: Draft) => {
    draftRef.current = d;
    setDraftState(d);
  };
  const edit = useCallback((change: (d: Draft) => Draft) => {
    draftRef.current = change(draftRef.current);
    setDraftState(draftRef.current);
  }, []);

  const [tab, setTab] = useState<TabKey>(initialTab);
  // Simple shows three tiers; a policy that already has per-task choices opens in Advanced so none are hidden.
  const [editorMode, setEditorMode] = useState<EditorMode>(() => initialEditor ?? (hasPerTaskChoices(policy.tasks) ? "advanced" : "simple"));
  /** Places both this admin and someone else changed; saving keeps this admin's value. */
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  /** Someone else's save was merged under unsaved edits. */
  const [mergedElsewhere, setMergedElsewhere] = useState(false);
  const [renaming, setRenaming] = useState(false);
  // Bumped whenever the draft is replaced wholesale, so the settings forms drop
  // any half-typed text instead of keeping it over the value they now show.
  const [formsKey, setFormsKey] = useState(0);
  const [resets, setResets] = useState<Readonly<Record<string, number>>>({});
  const [deleting, setDeleting] = useState(false);
  const patch = policyPatch(baseline, draft);
  const dirty = Object.keys(patch).length > 0;
  // Text in a field that cannot be saved yet is an edit too, even when the draft
  // matches what is stored (pasted "999" never passes a valid value up).
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(new Set());
  const edited = dirty || invalid.size > 0;
  const invalidRef = useRef(invalid);
  invalidRef.current = invalid;

  const onInvalid = useCallback((key: string, bad: boolean) => {
    setInvalid((cur) => {
      if (cur.has(key) === bad) return cur;
      const next = new Set(cur);
      if (bad) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // While a save is in flight the draft's edits are relative to what was submitted, not to the
  // baseline, so newer versions wait until it settles (see `catchUp`).
  const saving = useRef(false);

  const addConflicts = (found: Conflict[]) => {
    if (found.length) setConflicts((cur) => [...cur, ...found.filter((c) => !cur.some((o) => sameConflict(o, c)))]);
  };

  /**
   * Moves onto a newer server version, keeping the edits made on top of `from`.
   * Versions are strictly increasing, so anything not newer than the baseline
   * (a slow refetch, a response overtaken by another) is ignored.
   */
  const rebase = (next: ModelPolicy, from: Draft, announce: boolean) => {
    if (saving.current || next.updatedAt <= baselineRef.current.updatedAt) return;
    const mine = draftRef.current;
    const merged = mergeDrafts(from, mine, toDraft(next), invalidRef.current);
    setBaseline(next);
    setDraft(merged.draft);
    addConflicts(merged.conflicts);
    if (announce && !sameDraft(mine, from) && !sameDraft(merged.draft, mine)) setMergedElsewhere(true);
  };

  // Follow changes made elsewhere, merging them under any unsaved edits.
  useEffect(() => {
    rebase(policy, toDraft(baselineRef.current), true);
    // Only a new server version matters here.
  }, [policy.updatedAt]);

  const { leaving, dialog } = useUnsavedChanges(edited, `Your changes to ${baseline.name} will be lost.`);

  const policyKey = qk.models.policy(policy.id);
  /** Puts a newer version in the cache without replacing an even newer one a refetch already brought. */
  const cache = (p: ModelPolicy) => {
    client.setQueryData<ModelPolicy>(policyKey, (cur) => (cur && cur.updatedAt > p.updatedAt ? cur : p));
    void client.invalidateQueries({ queryKey: qk.models.policies });
  };
  /** Takes in whatever newer version arrived while a save was in flight. */
  const catchUp = () => {
    const cached = client.getQueryData<ModelPolicy>(policyKey);
    if (cached) rebase(cached, toDraft(baselineRef.current), true);
  };

  const save = useMutation({
    mutationFn: async (): Promise<SaveOutcome> => {
      const submitted = draftRef.current;
      let base = baselineRef.current;
      let mine = submitted;
      // Someone may save between our read and our write; the server then refuses with 412. Merge
      // their version in and try again, unless the two of us changed the same place.
      for (let attempt = 1; ; attempt++) {
        try {
          return { kind: "saved", saved: await savePolicyIfUnchanged(base, policyPatch(base, mine)), submitted };
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 412) || attempt === 3) throw err;
        }
        const latest = await api.models.policy(base.id);
        const merged = mergeDrafts(toDraft(base), mine, toDraft(latest));
        if (merged.conflicts.length) return { kind: "conflict", latest };
        base = latest;
        mine = merged.draft;
      }
    },
    onSuccess: (outcome) => {
      saving.current = false;
      if (outcome.kind === "conflict") {
        cache(outcome.latest);
        rebase(outcome.latest, toDraft(baselineRef.current), false);
      } else {
        const { saved, submitted } = outcome;
        cache(saved);
        // Edits made while the save was in flight are relative to what was submitted. Conflicts
        // from before are settled by this save; only a clash with an in-flight edit is new.
        const merged = mergeDrafts(submitted, draftRef.current, toDraft(saved), invalidRef.current);
        setBaseline(saved);
        setDraft(merged.draft);
        setConflicts(merged.conflicts);
        setMergedElsewhere(false);
        toast.success("Policy saved.");
      }
      catchUp();
    },
    onError: () => {
      saving.current = false;
      catchUp();
    },
  });
  const startSave = () => {
    saving.current = true;
    save.mutate();
  };

  const makeDefault = useMutation({
    mutationFn: () => api.models.makeDefault(baseline.id),
    onSuccess: (saved) => {
      // Another policy just stopped being the default.
      void client.invalidateQueries({ queryKey: qk.models.all });
      cache(saved);
      // Keeps any unsaved edits.
      rebase(saved, toDraft(baselineRef.current), true);
      toast.success(`${saved.name} is now the workspace default.`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const onRenamed = (saved: ModelPolicy) => {
    cache(saved);
    rebase(saved, toDraft(baselineRef.current), true);
  };

  const discard = () => {
    setDraft(toDraft(baselineRef.current));
    setConflicts([]);
    setMergedElsewhere(false);
    setFormsKey((k) => k + 1);
    save.reset();
  };

  /** Resolves every conflict in the other admin's favour, keeping the rest of the edits. */
  const takeTheirs = () => {
    const theirs = toDraft(baselineRef.current);
    edit((d) => {
      const next = structuredClone(d);
      for (const c of conflicts) {
        if (c.kind === "cell") {
          const route = (next.tasks[c.task] ??= { simple: [], standard: [], complex: [] });
          route[c.tier] = [...(theirs.tasks[c.task]?.[c.tier] ?? [])];
        } else (next[c.group] as Record<string, unknown>)[c.field] = structuredClone((theirs[c.group] as Record<string, unknown>)[c.field]);
      }
      return { ...next, tasks: normalizeTasks(next.tasks) };
    });
    // A field holding text not yet valid shows theirs, even if the draft already held that value.
    setResets((cur) => {
      const next = { ...cur };
      for (const c of conflicts) if (c.kind === "setting") next[c.field] = (next[c.field] ?? 0) + 1;
      return next;
    });
    setConflicts([]);
  };

  const policyList = withPolicy(policies.data?.items ?? [], baseline);
  const usedBy = policies.data ? (bots.data?.items ?? []).filter((b) => effectivePolicy(b, policyList)?.id === baseline.id) : [];
  const subtitle = baseline.isDefault
    ? "Workspace default: every bot without a policy of its own uses it, with any pinned model as the last resort"
    : baseline.description || "Bots set to this policy use it";
  // A conflict the admin settled by hand (their value matches the other admin's again) no longer counts,
  // unless the field still holds text not yet valid: the draft's value there is not what was typed.
  const baselineDraft = toDraft(baseline);
  const conflictPlaces = [
    ...new Set(
      conflicts
        .filter((c) => (c.kind === "setting" && invalid.has(c.field)) || !sameValue(conflictValue(draft, c), conflictValue(baselineDraft, c)))
        .map(conflictLabel),
    ),
  ];

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={<BackToModels />}
        title={
          <span className="flex items-center gap-2">
            <span className="truncate">{baseline.name}</span>
            {baseline.isDefault && <Pill tone="accent">Default</Pill>}
          </span>
        }
        subtitle={subtitle}
        actions={
          <>
            {edited && <span className="hidden text-[12px] text-subtle wide:inline">Unsaved changes</span>}
            {edited && (
              <Button onClick={discard} className="max-shell:hidden">
                Discard
              </Button>
            )}
            {!baseline.isDefault && (
              <Button onClick={() => makeDefault.mutate()} loading={makeDefault.isPending} className="max-shell:hidden">
                Make default
              </Button>
            )}
            <Menu
              trigger={
                <IconButton label="More policy actions" variant="secondary">
                  <Icon.More size={16} />
                </IconButton>
              }
              items={[
                { label: "Rename or describe", onSelect: () => setRenaming(true) },
                ...(baseline.isDefault ? [] : [{ label: "Make default", onSelect: () => makeDefault.mutate() }]),
                { label: "Delete policy", danger: true, onSelect: () => setDeleting(true) },
              ]}
            />
            <ActionHint reason={invalid.size ? "Fix the highlighted fields" : !dirty && "No changes"}>
              <Button variant="primary" loading={save.isPending} disabled={!dirty || invalid.size > 0} onClick={startSave}>
                Save
              </Button>
            </ActionHint>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-4 p-4 shell:p-6">
          {edited && (
            <div className="flex items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-2.5 text-[13px] shell:hidden">
              <span className="text-subtle">Unsaved changes</span>
              <Button size="sm" onClick={discard}>
                Discard
              </Button>
            </div>
          )}
          {conflictPlaces.length > 0 && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-danger bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-start gap-2">
                <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
                <span>
                  Someone else also changed {conflictPlaces.join(", ")} while you were editing. Saving replaces their version of {conflictPlaces.length === 1 ? "it" : "these"} with
                  yours; their other changes are already included.
                  {invalid.size > 0 && " What you typed is kept: fix the highlighted settings to save it."}
                </span>
              </span>
              <Button size="sm" onClick={takeTheirs}>
                Use their version of {conflictPlaces.length === 1 ? "it" : "these"}
              </Button>
            </div>
          )}
          {mergedElsewhere && conflictPlaces.length === 0 && dirty && (
            <div role="status" className="flex items-center gap-2 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <Icon.Info size={16} className="text-accent" />
              Someone else changed this policy while you were editing. Their changes are included; yours are still unsaved.
            </div>
          )}
          {profiles.error && profiles.data && (
            <p role="status" className="m-0 text-[13px] text-subtle">
              Couldn't refresh the list of models: {errorMessage(profiles.error)} Showing the last list loaded.
            </p>
          )}
          {save.error && (
            <div role="alert" className="flex items-start gap-2.5 rounded-panel border border-danger bg-surface px-4 py-3 text-[13px]">
              <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
              <span>
                <strong className="font-semibold">Couldn't save. </strong>
                {errorMessage(save.error)} Your changes are still here.
              </span>
            </div>
          )}
          {invalid.size > 0 && (
            <p role="status" className="m-0 text-[13px] text-danger">
              Fix the highlighted {invalid.size === 1 ? "setting" : "settings"} to save.
            </p>
          )}
          {bots.data && policies.data && (
            <p className="m-0 text-[13px] text-subtle">
              {usedBy.length === 0 ? "No bot uses this policy yet." : `Used by ${usedBy.map((b) => b.name).join(", ")}.`}
            </p>
          )}
          <FieldResets.Provider value={resets}>
            <Tabs<TabKey>
              label="Policy"
              value={tab}
              onChange={(next) => {
                // Leaving the tab would unmount a field holding text that cannot be saved, and the draft
                // would keep the last valid value typed on the way to it. Stay until it is fixed.
                if (invalid.size > 0) {
                  document.querySelector<HTMLElement>('[role="tabpanel"] [aria-invalid="true"]')?.focus();
                  return;
                }
                setTab(next);
              }}
              items={[
                {
                  key: "models",
                  label: "Models per task",
                  panel: (
                    <ModelsPanel
                      mode={editorMode}
                      onMode={setEditorMode}
                      tasks={draft.tasks}
                      onChange={(tasks) => edit((d) => ({ ...d, tasks }))}
                      profiles={profiles.data?.items ?? []}
                    />
                  ),
                },
                {
                  key: "complexity",
                  label: "Complexity",
                  panel: <ComplexityForm key={formsKey} value={draft.complexity} onChange={(complexity) => edit((d) => ({ ...d, complexity }))} onInvalid={onInvalid} />,
                },
                {
                  key: "compaction",
                  label: "Compaction",
                  panel: (
                    <CompactionForm
                      key={formsKey}
                      value={draft.compaction}
                      onChange={(compaction) => edit((d) => ({ ...d, compaction }))}
                      onInvalid={onInvalid}
                      tasks={draft.tasks}
                      profiles={profileMap}
                    />
                  ),
                },
                {
                  key: "review",
                  label: "Reviews",
                  panel: <ReviewForm key={formsKey} value={draft.review} onChange={(review) => edit((d) => ({ ...d, review }))} onInvalid={onInvalid} />,
                },
                { key: "try", label: "Try it", panel: <PreviewPanel policy={baseline} profiles={profileMap} unsaved={dirty} /> },
              ]}
            />
          </FieldResets.Provider>
        </div>
      </div>

      {renaming && <RenameDialog policy={baseline} onClose={() => setRenaming(false)} onSaved={onRenamed} />}
      {deleting && (
        <DeletePolicyDialog
          policy={baseline}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            leaving.current = true;
            void navigate({ to: "/models/policies" });
          }}
        />
      )}
      {dialog}
    </main>
  );
}

export type EditorMode = "simple" | "advanced";

const EDITOR_MODES: { mode: EditorMode; label: string; hint: string }[] = [
  { mode: "simple", label: "Simple (3 tiers)", hint: "Fast, Everyday and Heavy models" },
  { mode: "advanced", label: "Advanced (all 10 tasks)", hint: "Models per task and complexity tier" },
];

/**
 * The models tab: the three-tier form or the full matrix, over the same draft. A policy with per-task
 * choices shows its tiers read only in Simple mode until the admin agrees to replace those choices.
 */
function ModelsPanel({
  mode,
  onMode,
  tasks,
  onChange,
  profiles,
}: {
  mode: EditorMode;
  onMode: (mode: EditorMode) => void;
  tasks: ModelPolicy["tasks"];
  onChange: (tasks: ModelPolicy["tasks"]) => void;
  profiles: ModelProfile[];
}) {
  const [replacing, setReplacing] = useState(false);
  const perTask = hasPerTaskChoices(tasks);
  // Once a tier edit has replaced the per-task choices, a later Discard that brings them back asks again.
  if (replacing && !perTask) setReplacing(false);
  const locked = perTask && !replacing;
  return (
    <div className="flex flex-col gap-3">
      <div role="radiogroup" aria-label="Editor" className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:self-start">
        {EDITOR_MODES.map((m) => (
          <button
            key={m.mode}
            type="button"
            role="radio"
            aria-checked={mode === m.mode}
            onClick={() => {
              if (m.mode === "advanced") setReplacing(false);
              onMode(m.mode);
            }}
            className={cn(
              "flex cursor-pointer flex-col items-start gap-0.5 rounded-control border bg-surface px-3 py-2 text-left touch-target",
              mode === m.mode ? "border-accent outline outline-1 outline-accent" : "border-line hover:bg-sunken",
            )}
          >
            <span className="text-[14px] font-semibold">{m.label}</span>
            <span className="text-[12px] text-subtle">{m.hint}</span>
          </button>
        ))}
      </div>
      {mode === "advanced" ? (
        <PolicyMatrix tasks={tasks} onChange={onChange} profiles={profiles} />
      ) : (
        <>
          {locked && (
            <div role="note" className="flex flex-col items-start gap-2 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-start gap-2">
                <Icon.Info size={16} className="mt-0.5 shrink-0 text-accent" />
                <span>
                  This policy has per-task choices the three tiers can't show, so the tiers below are read only. Editing them replaces every task's models with
                  the tiers' (voice stays). Nothing changes until you edit a tier and save.
                </span>
              </span>
              <span className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setReplacing(true)}>
                  Edit tiers anyway
                </Button>
                <Button size="sm" onClick={() => onMode("advanced")}>
                  Keep per-task choices
                </Button>
              </span>
            </div>
          )}
          <SimplePolicyForm tasks={tasks} onChange={onChange} profiles={profiles} disabled={locked} />
        </>
      )}
    </div>
  );
}

const sameConflict = (a: Conflict, b: Conflict) => JSON.stringify(a) === JSON.stringify(b);
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Naming = Pick<ModelPolicy, "name" | "description">;
const NAMING_LABEL: Record<keyof Naming, string> = { name: "name", description: "description" };
type RenameOutcome = { kind: "saved"; saved: ModelPolicy } | { kind: "conflict"; latest: ModelPolicy; mine: Naming; fields: (keyof Naming)[] };

/**
 * Sends only the fields the admin changed, guarded by the version the dialog
 * opened on, so editing the description never puts back a name someone else
 * just changed. Their change to a field this admin left alone is taken in;
 * both changing the same field is shown, and saving again keeps this admin's.
 */
function RenameDialog({ policy, onClose, onSaved }: { policy: ModelPolicy; onClose: () => void; onSaved: (p: ModelPolicy) => void }) {
  const toast = useToast();
  const [base, setBase] = useState(policy);
  const [name, setName] = useState(policy.name);
  const [description, setDescription] = useState(policy.description);
  const [conflicts, setConflicts] = useState<(keyof Naming)[]>([]);
  // A rename saved offline is taken back by Cancel, closing or leaving (see lib/takeBack.ts). What is sent is the name
  // and description as confirmed. Rendered only while open, so a rename sent from an earlier opening never closes a later one.
  const save = useDiscardableMutation({
    mutationFn: async (confirmed: { base: ModelPolicy; mine: Naming }): Promise<RenameOutcome> => {
      let from = confirmed.base;
      let mine = confirmed.mine;
      for (let attempt = 1; ; attempt++) {
        const delta: Partial<Naming> = {};
        if (mine.name !== from.name) delta.name = mine.name;
        if (mine.description !== from.description) delta.description = mine.description;
        if (!Object.keys(delta).length) return { kind: "saved", saved: from };
        try {
          return { kind: "saved", saved: await savePolicyIfUnchanged(from, delta) };
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 412) || attempt === 3) throw err;
        }
        const latest = await api.models.policy(from.id);
        const n = pick(from.name, mine.name, latest.name);
        const d = pick(from.description, mine.description, latest.description);
        mine = { name: n.value, description: d.value };
        const fields = [...(n.conflict ? (["name"] as const) : []), ...(d.conflict ? (["description"] as const) : [])];
        if (fields.length) return { kind: "conflict", latest, mine, fields };
        from = latest;
      }
    },
    onSuccess: (outcome) => {
      if (outcome.kind === "conflict") {
        setBase(outcome.latest);
        setName(outcome.mine.name);
        setDescription(outcome.mine.description);
        setConflicts(outcome.fields);
        onSaved(outcome.latest);
        if (!guard.shown.current) toast.error(`${policy.name} was not renamed: someone else changed it meanwhile.`);
        return;
      }
      onSaved(outcome.saved);
      if (guard.shown.current) onClose();
      else toast.success(`${policy.name} renamed to ${outcome.saved.name}.`);
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${policy.name} was not renamed. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [save], onClose);
  const takeTheirs = () => {
    if (conflicts.includes("name")) setName(base.name);
    if (conflicts.includes("description")) setDescription(base.description);
    setConflicts([]);
  };
  // A clash the admin settled by hand no longer counts.
  const open = conflicts.filter((f) => (f === "name" ? name.trim() : description.trim()) !== base[f]);
  return (
    <Dialog
      open
      onClose={guard.close}
      title="Rename policy"
      onSubmit={() => name.trim() && guard.once(() => save.mutate({ base, mine: { name: name.trim(), description: description.trim() } }))}
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          <ActionHint reason={!name.trim() && "Enter a name"}>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!name.trim()}>
              Save
            </Button>
          </ActionHint>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name">{({ id }) => <Input id={id} disabled={save.isPending} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Description">
          {({ id }) => <Textarea id={id} disabled={save.isPending} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        {save.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. The new name will be saved when you're back online. Cancel to keep the old one.
          </p>
        )}
        {open.length > 0 && (
          <div role="alert" className="flex flex-col items-start gap-2 text-[13px]">
            <span>
              Someone else also changed the {open.map((f) => NAMING_LABEL[f]).join(" and ")} while you were editing
              {open.includes("name") ? `: they named it “${base.name}”` : ""}. Saving replaces their version with yours.
            </span>
            <Button size="sm" onClick={takeTheirs}>
              Use theirs
            </Button>
          </div>
        )}
        {save.error && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(save.error)}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** A Delete confirmed offline is taken back by Cancel, closing or leaving (see lib/takeBack.ts). */
function DeletePolicyDialog({ policy, onClose, onDeleted }: { policy: ModelPolicy; onClose: () => void; onDeleted: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const remove = useDiscardableMutation({
    mutationFn: (_: void) => api.models.removePolicy(policy.id),
    onSuccess: () => {
      client.removeQueries({ queryKey: qk.models.policy(policy.id) });
      void client.invalidateQueries({ queryKey: qk.models.policies });
      toast.success(`${policy.name} deleted.`);
      if (!guard.shown.current) return;
      onClose();
      onDeleted();
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${policy.name} was not deleted. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [remove], onClose);
  return (
    <Dialog
      open
      onClose={guard.close}
      title={`Delete ${policy.name}?`}
      description="This can't be undone."
      footer={
        <>
          <Button disabled={guard.sending} onClick={guard.close}>
            Cancel
          </Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => guard.once(() => remove.mutate())}>
            Delete policy
          </Button>
        </>
      }
    >
      <p className="m-0 text-[14px]">The default policy, and a policy a bot still uses, can't be deleted. Past routing decisions stay in the log.</p>
      {remove.isPaused && (
        <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
          You're offline. {policy.name} will be deleted when you're back online. Cancel to keep it.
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
