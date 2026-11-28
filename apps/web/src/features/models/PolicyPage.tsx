import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { reviewSettings, type ModelPolicy, type ModelPolicyPatch, type ReviewSettings } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Dialog, ErrorState, Field, Icon, IconButton, Input, ListSkeleton, Menu, PageHeader, Pill, Tabs, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { useUnsavedChanges } from "../settings/useUnsavedChanges.tsx";
import { usePolicy, useProfiles } from "./hooks.ts";
import { normalizeTasks } from "./logic.ts";
import { BackToModels } from "./ModelsLayout.tsx";
import { PolicyMatrix } from "./PolicyMatrix.tsx";
import { PreviewPanel } from "./PreviewPanel.tsx";
import { CompactionForm, ComplexityForm, ReviewForm } from "./SettingsForms.tsx";

export function PolicyRoute() {
  const { policyId } = useParams({ from: "/models/policies/$policyId" });
  return <PolicyLoader key={policyId} id={policyId} />;
}

function PolicyLoader({ id }: { id: string }) {
  const policy = usePolicy(id);
  const profiles = useProfiles();
  if (policy.error || profiles.error) {
    const err = policy.error ?? profiles.error;
    const missing = err instanceof ApiError && err.isNotFound && policy.error;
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

type Draft = Pick<ModelPolicy, "tasks" | "complexity" | "compaction"> & { review: ReviewSettings };
const toDraft = (p: ModelPolicy): Draft => ({
  tasks: normalizeTasks(p.tasks),
  complexity: structuredClone(p.complexity),
  compaction: structuredClone(p.compaction),
  // Policies saved before reviews existed have none stored; they run on the defaults.
  review: structuredClone(reviewSettings(p)),
});
type TabKey = "models" | "complexity" | "compaction" | "review" | "try";

/** Only the parts of the draft that differ from the stored policy. */
export function policyPatch(base: ModelPolicy, draft: Draft): ModelPolicyPatch {
  const b = toDraft(base);
  const out: ModelPolicyPatch = {};
  if (JSON.stringify(b.tasks) !== JSON.stringify(draft.tasks)) out.tasks = draft.tasks;
  if (JSON.stringify(b.complexity) !== JSON.stringify(draft.complexity)) out.complexity = draft.complexity;
  if (JSON.stringify(b.compaction) !== JSON.stringify(draft.compaction)) out.compaction = draft.compaction;
  if (JSON.stringify(b.review) !== JSON.stringify(draft.review)) out.review = draft.review;
  return out;
}

export function PolicyEditor({ policy, initialTab = "models" }: { policy: ModelPolicy; initialTab?: TabKey }) {
  const client = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const profiles = useProfiles();
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const profileMap = useMemo(() => new Map((profiles.data?.items ?? []).map((p) => [p.id, p])), [profiles.data]);

  const [baseline, setBaseline] = useState(policy);
  const [draft, setDraft] = useState<Draft>(() => toDraft(policy));
  const [tab, setTab] = useState<TabKey>(initialTab);
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(new Set());
  const [changedElsewhere, setChangedElsewhere] = useState<ModelPolicy | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const patch = policyPatch(baseline, draft);
  const dirty = Object.keys(patch).length > 0;

  const onInvalid = useCallback((key: string, bad: boolean) => {
    setInvalid((cur) => {
      if (cur.has(key) === bad) return cur;
      const next = new Set(cur);
      if (bad) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  // Follow changes made elsewhere when there is nothing to lose; otherwise say so.
  useEffect(() => {
    if (policy.updatedAt === baseline.updatedAt) return;
    if (!dirty) {
      setBaseline(policy);
      setDraft(toDraft(policy));
    } else setChangedElsewhere(policy);
    // Only a new server version matters here.
  }, [policy.updatedAt]);

  const { leaving, dialog } = useUnsavedChanges(dirty, `Your changes to ${baseline.name} will be lost.`);

  const applySaved = (saved: ModelPolicy) => {
    client.setQueryData(qk.models.policy(saved.id), saved);
    void client.invalidateQueries({ queryKey: qk.models.policies });
    setBaseline(saved);
    setDraft(toDraft(saved));
    setChangedElsewhere(null);
  };

  const save = useMutation({
    mutationFn: () => api.models.updatePolicy(baseline.id, patch),
    onSuccess: (saved) => {
      applySaved(saved);
      toast.success("Policy saved.");
    },
  });

  const makeDefault = useMutation({
    mutationFn: () => api.models.makeDefault(baseline.id),
    onSuccess: (saved) => {
      // Another policy just stopped being the default.
      void client.invalidateQueries({ queryKey: qk.models.all });
      client.setQueryData(qk.models.policy(saved.id), saved);
      // Keeps any unsaved edits: the draft is compared against the new baseline.
      setBaseline(saved);
      toast.success(`${saved.name} is now the workspace default.`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const discard = () => {
    const to = changedElsewhere ?? baseline;
    setBaseline(to);
    setDraft(toDraft(to));
    setChangedElsewhere(null);
  };

  const usedBy = (bots.data?.items ?? []).filter((b) => b.modelPolicyId === baseline.id || (baseline.isDefault && !b.modelPolicyId && !b.routing));
  const subtitle = baseline.isDefault ? "Workspace default: bots without a policy or a pinned model use it" : baseline.description || "Bots set to this policy use it";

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
            {dirty && <span className="hidden text-[12px] text-subtle wide:inline">Unsaved changes</span>}
            {dirty && (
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
              <Button variant="primary" loading={save.isPending} disabled={!dirty || invalid.size > 0} onClick={() => save.mutate()}>
                Save
              </Button>
            </ActionHint>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-4 p-4 shell:p-6">
          {dirty && (
            <div className="flex items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-2.5 text-[13px] shell:hidden">
              <span className="text-subtle">Unsaved changes</span>
              <Button size="sm" onClick={discard}>
                Discard
              </Button>
            </div>
          )}
          {changedElsewhere && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
              <span className="flex items-center gap-2">
                <Icon.Info size={16} className="text-accent" />
                Someone else changed this policy while you were editing. Saving keeps your version of the parts you changed.
              </span>
              <Button size="sm" onClick={discard}>
                Load their version
              </Button>
            </div>
          )}
          {save.error && (
            <div role="alert" className="flex items-start gap-2.5 rounded-panel border border-danger bg-surface px-4 py-3 text-[13px]">
              <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
              <span>
                <strong className="font-semibold">Couldn't save. </strong>
                {errorMessage(save.error)}
              </span>
            </div>
          )}
          {invalid.size > 0 && (
            <p role="status" className="m-0 text-[13px] text-danger">
              Fix the highlighted {invalid.size === 1 ? "setting" : "settings"} to save.
            </p>
          )}
          {bots.data && (
            <p className="m-0 text-[13px] text-subtle">
              {usedBy.length === 0 ? "No bot uses this policy yet." : `Used by ${usedBy.map((b) => b.name).join(", ")}.`}
            </p>
          )}
          <Tabs<TabKey>
            label="Policy"
            value={tab}
            onChange={setTab}
            items={[
              {
                key: "models",
                label: "Models per task",
                panel: <PolicyMatrix tasks={draft.tasks} onChange={(tasks) => setDraft((d) => ({ ...d, tasks }))} profiles={profiles.data?.items ?? []} />,
              },
              {
                key: "complexity",
                label: "Complexity",
                panel: <ComplexityForm value={draft.complexity} onChange={(complexity) => setDraft((d) => ({ ...d, complexity }))} onInvalid={onInvalid} />,
              },
              {
                key: "compaction",
                label: "Compaction",
                panel: (
                  <CompactionForm
                    value={draft.compaction}
                    onChange={(compaction) => setDraft((d) => ({ ...d, compaction }))}
                    onInvalid={onInvalid}
                    tasks={draft.tasks}
                    profiles={profileMap}
                  />
                ),
              },
              {
                key: "review",
                label: "Reviews",
                panel: <ReviewForm value={draft.review} onChange={(review) => setDraft((d) => ({ ...d, review }))} onInvalid={onInvalid} />,
              },
              { key: "try", label: "Try it", panel: <PreviewPanel policy={baseline} profiles={profileMap} unsaved={dirty} /> },
            ]}
          />
        </div>
      </div>

      {renaming && <RenameDialog policy={baseline} onClose={() => setRenaming(false)} onSaved={applySaved} />}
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

/**
 * A rename saved offline is taken back by Cancel, closing or leaving (see lib/takeBack.ts). The name and description
 * sent are the ones confirmed; the fields are disabled until it answers. Rendered only while open, so a rename already
 * sent from an earlier opening never closes a later one.
 */
function RenameDialog({ policy, onClose, onSaved }: { policy: ModelPolicy; onClose: () => void; onSaved: (p: ModelPolicy) => void }) {
  const toast = useToast();
  const [name, setName] = useState(policy.name);
  const [description, setDescription] = useState(policy.description);
  const save = useDiscardableMutation({
    mutationFn: (input: { name: string; description: string }) => api.models.updatePolicy(policy.id, input),
    onSuccess: (p: ModelPolicy) => {
      onSaved(p);
      if (guard.shown.current) onClose();
      else toast.success(`${policy.name} renamed to ${p.name}.`);
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${policy.name} was not renamed. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(true, [save], onClose);
  return (
    <Dialog
      open
      onClose={guard.close}
      title="Rename policy"
      onSubmit={() => name.trim() && guard.once(() => save.mutate({ name: name.trim(), description: description.trim() }))}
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
