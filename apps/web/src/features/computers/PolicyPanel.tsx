import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import type { CoordinatorPolicy } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, DefinitionList, Field, Input, QueryState, SectionLabel, Switch, useToast } from "../../ui/index.ts";
import { DurationInput } from "../../ui/DurationInput.tsx";
import { oneShot } from "./oneShot.ts";

type Errors = Partial<Record<keyof CoordinatorPolicy, string>>;

/** Mirrors the limits of `CoordinatorPolicy` in packages/core/src/domain.ts, in words. */
export function validatePolicy(p: CoordinatorPolicy): Errors {
  const e: Errors = {};
  const whole = (n: number) => Number.isInteger(n);
  if (!whole(p.maxConcurrent) || p.maxConcurrent < 1 || p.maxConcurrent > 64) e.maxConcurrent = "Enter a whole number from 1 to 64.";
  if (!whole(p.idleTimeoutSeconds) || p.idleTimeoutSeconds < 10 || p.idleTimeoutSeconds > 86_400)
    e.idleTimeoutSeconds = "Enter a time from 10 seconds to 1 day.";
  if (!whole(p.maxLifetimeSeconds) || p.maxLifetimeSeconds < 0) e.maxLifetimeSeconds = "Enter a whole number of seconds, or 0 for no limit.";
  if (!whole(p.leaseTtlSeconds) || p.leaseTtlSeconds < 5 || p.leaseTtlSeconds > 3600) e.leaseTtlSeconds = "Enter a time from 5 seconds to 1 hour.";
  if (!whole(p.autoUpdateMaxDiskMiB) || p.autoUpdateMaxDiskMiB < 0 || p.autoUpdateMaxDiskMiB > 65_536)
    e.autoUpdateMaxDiskMiB = "Enter a whole number of MiB from 0 to 65536.";
  return e;
}

const same = (a: CoordinatorPolicy, b: CoordinatorPolicy) => (Object.keys(a) as (keyof CoordinatorPolicy)[]).every((k) => a[k] === b[k]);

/**
 * The coordinator policy, bound to GET/PUT /api/coordinator/policy and saved
 * explicitly. `readOnly` (members: the PUT is admin-only) shows the values
 * without a form.
 */
export function PolicyPanel({ readOnly = false }: { readOnly?: boolean }) {
  const query = useQuery({ queryKey: qk.computers.policy, queryFn: api.coordinator.policy });
  return (
    <section aria-labelledby="policy-h" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <SectionLabel>
          <span id="policy-h">Coordinator policy</span>
        </SectionLabel>
        <span className="text-[13px] text-subtle">
          {readOnly ? "Applies to every bot's computer. Only an admin can change it." : "Applies to every bot's computer."}
        </span>
      </div>
      <QueryState query={query}>{(policy) => (readOnly ? <PolicySummary policy={policy} /> : <PolicyForm saved={policy} />)}</QueryState>
    </section>
  );
}

function span(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400} day${seconds === 86_400 ? "" : "s"}`;
  if (seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? "" : "s"}`;
  if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
  return `${seconds} seconds`;
}

export function PolicySummary({ policy }: { policy: CoordinatorPolicy }) {
  return (
    <DefinitionList
      items={[
        ["Max concurrent computers", <span className="font-mono">{policy.maxConcurrent}</span>],
        ["Idle timeout", span(policy.idleTimeoutSeconds)],
        ["Evict least-recently-used when full", policy.evictLruWhenFull ? "On" : "Off"],
        ["Snapshot disk on shutdown", policy.snapshotOnShutdown ? "On" : "Off"],
        ["Max lifetime", policy.maxLifetimeSeconds === 0 ? "No limit" : span(policy.maxLifetimeSeconds)],
        ["Lease length", span(policy.leaseTtlSeconds)],
      ]}
    />
  );
}

export function PolicyForm({ saved }: { saved: CoordinatorPolicy }) {
  const client = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState(saved);
  const [showErrors, setShowErrors] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  // A refetch after someone else saved replaces an untouched form.
  const [base, setBase] = useState(saved);
  useEffect(() => {
    if (!same(saved, base)) {
      if (same(draft, base)) setDraft(saved);
      setBase(saved);
    }
  }, [saved, base, draft]);

  const errors = validatePolicy(draft);
  const invalid = Object.keys(errors).length > 0;
  const dirty = !same(draft, saved);
  const save = useMutation({
    ...oneShot,
    mutationFn: (p: CoordinatorPolicy) => api.coordinator.setPolicy(p),
    onSuccess: (p) => {
      client.setQueryData(qk.computers.policy, p);
      setDraft(p);
      setBase(p);
      setServerError(null);
      setShowErrors(false);
      toast.success("Policy saved.");
    },
    onError: (err) => setServerError(errorMessage(err)),
  });
  const set = <K extends keyof CoordinatorPolicy>(k: K, v: CoordinatorPolicy[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const err = (k: keyof CoordinatorPolicy) => (showErrors ? errors[k] : undefined);

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setShowErrors(true);
        if (!invalid) save.mutate(draft);
      }}
    >
      <Field label="Max concurrent computers" hint="How many computers may run at once on this host." error={err("maxConcurrent")}>
        {({ id, describedBy, invalid }) => (
          <Input
            id={id}
            inputMode="numeric"
            className="font-mono"
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            value={Number.isNaN(draft.maxConcurrent) ? "" : String(draft.maxConcurrent)}
            onChange={(e) => set("maxConcurrent", /^\d+$/.test(e.target.value) ? Number(e.target.value) : NaN)}
          />
        )}
      </Field>
      <Field label="Idle timeout" hint="Stop a computer after this long with no lease and no activity. A bot's own setting overrides it." error={err("idleTimeoutSeconds")}>
        {({ id, describedBy, invalid }) => (
          <DurationInput id={id} describedBy={describedBy} invalid={invalid} units={["seconds", "minutes", "hours"]} value={draft.idleTimeoutSeconds} onChange={(v) => set("idleTimeoutSeconds", v)} />
        )}
      </Field>
      <ToggleRow
        label="Evict least-recently-used when full"
        hint="When every slot is taken, stop the idle computer used longest ago. Otherwise the new start fails until a slot frees."
        checked={draft.evictLruWhenFull}
        onChange={(v) => set("evictLruWhenFull", v)}
      />
      <ToggleRow
        label="Snapshot disk on shutdown"
        hint="Save the computer's disk to object storage when it stops, and restore it on the next boot."
        checked={draft.snapshotOnShutdown}
        onChange={(v) => set("snapshotOnShutdown", v)}
      />
      <Field
        label="Max lifetime"
        hint={draft.maxLifetimeSeconds === 0 ? "No limit. Enter a time to stop computers that run this long, once nothing holds them." : "Stop a computer after it has run this long, once nothing holds it. 0 means no limit."}
        error={err("maxLifetimeSeconds")}
      >
        {({ id, describedBy, invalid }) => (
          <DurationInput id={id} describedBy={describedBy} invalid={invalid} units={["seconds", "minutes", "hours", "days"]} value={draft.maxLifetimeSeconds} onChange={(v) => set("maxLifetimeSeconds", v)} />
        )}
      </Field>
      <Field label="Lease length" hint="How long a chat or routine holds a computer between heartbeats before the hold lapses." error={err("leaseTtlSeconds")}>
        {({ id, describedBy, invalid }) => (
          <DurationInput id={id} describedBy={describedBy} invalid={invalid} units={["seconds", "minutes"]} value={draft.leaseTtlSeconds} onChange={(v) => set("leaseTtlSeconds", v)} />
        )}
      </Field>
      <ToggleRow
        label="Update idle computers to a new image"
        hint="When this server gets a newer base image, restart idle computers onto it instead of waiting for them to stop. Each disk is first backed up to the server's backup bucket; without a bucket (BOTYARD_COMPUTER_BACKUP_S3_BUCKET) nothing is updated automatically."
        checked={draft.autoUpdateIdle}
        onChange={(v) => set("autoUpdateIdle", v)}
      />
      <Field
        label="Largest disk to update automatically"
        hint="Idle computers whose disk takes more than this on the host are left to move to the new image on their next restart, because their snapshot would be slow."
        error={err("autoUpdateMaxDiskMiB")}
      >
        {({ id, describedBy, invalid }) => (
          <span className="flex items-center gap-2">
            <Input
              id={id}
              inputMode="numeric"
              className="font-mono"
              disabled={!draft.autoUpdateIdle}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              value={Number.isNaN(draft.autoUpdateMaxDiskMiB) ? "" : String(draft.autoUpdateMaxDiskMiB)}
              onChange={(e) => set("autoUpdateMaxDiskMiB", /^\d+$/.test(e.target.value) ? Number(e.target.value) : NaN)}
            />
            <span className="text-[13px] text-subtle">MiB</span>
          </span>
        )}
      </Field>
      {showErrors && invalid && (
        <p role="alert" className="m-0 text-[13px] text-danger">
          Fix the highlighted fields to save.
        </p>
      )}
      {serverError && (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {serverError}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" className="flex-1" loading={save.isPending} disabled={!dirty}>
          Save policy
        </Button>
        <Button
          variant="ghost"
          disabled={!dirty || save.isPending}
          onClick={() => {
            setDraft(saved);
            setShowErrors(false);
            setServerError(null);
          }}
        >
          Reset
        </Button>
      </div>
      {save.isPending && <span className="text-[12px] text-subtle">Saving policy…</span>}
      {!dirty && <span className="text-[12px] text-subtle">No changes to save or reset.</span>}
    </form>
  );
}

function ToggleRow({ label, hint, checked, onChange }: { label: string; hint: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="flex flex-col">
        <span className="text-[13px] font-medium">{label}</span>
        <span className="text-[12px] text-subtle">{hint}</span>
      </span>
      <Switch aria-label={label} checked={checked} onChange={onChange} />
    </div>
  );
}
