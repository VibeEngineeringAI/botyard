/**
 * The policy editor's draft and the three-way merge that keeps it: unsaved
 * edits survive a newer server version (another admin's save, a rename, the
 * editor's own save returning while the admin kept typing), and only a place
 * both sides changed differently is reported as a conflict.
 *
 * Granularity: one model list per (task, tier) cell, and one field of each
 * settings group, so two admins editing different cells of the same task, or
 * different complexity fields, both keep their change.
 */
import type { ComplexityTier, ModelPolicy, ModelPolicyPatch, ReviewSettings, TaskKind } from "@botyard/core";
import { COMPLEXITY_ORDER } from "@botyard/core/rules";
import { COMPLEXITY_LABEL, isTiered, normalizeTasks, TASK_INFO, TASKS } from "./logic.ts";

/**
 * Core's `ReviewSettings.parse({})`: the review settings of a policy saved before reviews existed.
 * A copy, because core builds it with zod and `@botyard/core/rules` does not export it; merge.test.ts
 * asserts it equals core's.
 */
export const DEFAULT_REVIEW_SETTINGS: Readonly<ReviewSettings> = Object.freeze({
  enabled: true,
  everyMessages: 8,
  quietSeconds: 330,
  forceAfterMessages: 48,
  instructionsThreshold: 0.75,
  compactionThreshold: 0.65,
  minCompactTokens: 6000,
});

/** Core's `reviewSettings`: a policy's review settings, or the defaults. Returns a copy the caller may change. */
export const reviewSettings = (policy: { review?: ReviewSettings | undefined } | undefined): ReviewSettings =>
  structuredClone(policy?.review ?? DEFAULT_REVIEW_SETTINGS);

export type Draft = Pick<ModelPolicy, "tasks" | "complexity" | "compaction"> & { review: ReviewSettings };

export const toDraft = (p: ModelPolicy): Draft => ({
  tasks: normalizeTasks(p.tasks),
  complexity: structuredClone(p.complexity),
  compaction: structuredClone(p.compaction),
  // Policies saved before reviews existed have none stored; they run on the defaults.
  review: reviewSettings(p),
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only the parts of the draft that differ from the stored policy. */
export function policyPatch(base: ModelPolicy, draft: Draft): ModelPolicyPatch {
  const b = toDraft(base);
  const out: ModelPolicyPatch = {};
  if (!same(b.tasks, draft.tasks)) out.tasks = draft.tasks;
  if (!same(b.complexity, draft.complexity)) out.complexity = draft.complexity;
  if (!same(b.compaction, draft.compaction)) out.compaction = draft.compaction;
  if (!same(b.review, draft.review)) out.review = draft.review;
  return out;
}

export type Conflict = { kind: "cell"; task: TaskKind; tier: ComplexityTier } | { kind: "setting"; group: "complexity" | "compaction" | "review"; field: string };

const GROUP_LABEL = { complexity: "Complexity", compaction: "Compaction", review: "Reviews" } as const;

export function conflictLabel(c: Conflict): string {
  if (c.kind === "cell") return `${TASK_INFO[c.task].label}${isTiered(c.task) ? ` · ${COMPLEXITY_LABEL[c.tier]}` : ""}`;
  return `${GROUP_LABEL[c.group]} settings`;
}

/** What a draft holds at the place a conflict names. */
export function conflictValue(d: Draft, c: Conflict): unknown {
  return c.kind === "cell" ? (d.tasks[c.task]?.[c.tier] ?? []) : (d[c.group] as Record<string, unknown>)[c.field];
}

/** One value of a three-way merge: theirs unless only mine changed; mine when both changed differently, flagged. */
export function pick<T>(base: T, mine: T, theirs: T): { value: T; conflict: boolean } {
  if (same(mine, base)) return { value: theirs, conflict: false };
  if (same(theirs, base) || same(theirs, mine)) return { value: mine, conflict: false };
  return { value: mine, conflict: true };
}

/**
 * Like `pick`, for a value mine is still editing: mine always stays, and any
 * change of theirs clashes, even one equal to the draft, since the draft only
 * holds the last valid value typed on the way to the text in the field.
 */
function pickHeld<T>(base: T, mine: T, theirs: T): { value: T; conflict: boolean } {
  return { value: mine, conflict: !same(theirs, base) };
}

const cell = (tasks: ModelPolicy["tasks"], task: TaskKind, tier: ComplexityTier): string[] => tasks[task]?.[tier] ?? [];

/**
 * Rebases `mine` (edits made on top of `base`) onto `theirs`. The result keeps
 * every change of mine, takes every change of theirs that mine did not touch,
 * and on a real clash keeps mine and lists it in `conflicts` so the admin can
 * decide; saving the result then deliberately replaces their value.
 *
 * `held` names settings fields whose input holds text that cannot be saved yet
 * (pasted "999" never reaches the draft). They count as changed by mine, so a
 * newer version never overwrites what the admin is still typing there.
 */
export function mergeDrafts(base: Draft, mine: Draft, theirs: Draft, held: ReadonlySet<string> = new Set()): { draft: Draft; conflicts: Conflict[] } {
  const conflicts: Conflict[] = [];
  const tasks: ModelPolicy["tasks"] = {};
  for (const task of TASKS) {
    const route = { simple: [] as string[], standard: [] as string[], complex: [] as string[] };
    for (const tier of COMPLEXITY_ORDER) {
      const r = pick(cell(base.tasks, task, tier), cell(mine.tasks, task, tier), cell(theirs.tasks, task, tier));
      route[tier] = [...r.value];
      if (r.conflict) conflicts.push({ kind: "cell", task, tier });
    }
    tasks[task] = route;
  }
  const group = <K extends "complexity" | "compaction" | "review">(key: K): Draft[K] => {
    const out: Record<string, unknown> = {};
    const fields = new Set([...Object.keys(base[key]), ...Object.keys(mine[key]), ...Object.keys(theirs[key])]);
    for (const field of fields) {
      const get = (d: Draft) => (d[key] as Record<string, unknown>)[field];
      const r = held.has(field) ? pickHeld(get(base), get(mine), get(theirs)) : pick(get(base), get(mine), get(theirs));
      if (r.value !== undefined) out[field] = structuredClone(r.value);
      if (r.conflict) conflicts.push({ kind: "setting", group: key, field });
    }
    return out as Draft[K];
  };
  return {
    draft: { tasks: normalizeTasks(tasks), complexity: group("complexity"), compaction: group("compaction"), review: group("review") },
    conflicts,
  };
}
