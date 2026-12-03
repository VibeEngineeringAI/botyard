import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import type { ComplexityTier, ModelPolicy, ModelProfile, TaskKind } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { Card, Icon, IconButton, Mono, Pill, Select } from "../../ui/index.ts";
import { moveItem } from "../bots/RoutingSection.tsx";
import {
  COMPLEXITY_LABEL,
  MODEL_TIER_LABEL,
  TASKS,
  TASK_INFO,
  cellsFor,
  contextSpread,
  emptyRoute,
  hasEntry,
  isTiered,
  normalizeTasks,
  policyWarnings,
  resolveCell,
  tokens,
  warningText,
} from "./logic.ts";

export const MAX_PER_CELL = 8;

type Tasks = ModelPolicy["tasks"];

export interface PolicyMatrixProps {
  tasks: Tasks;
  onChange: (tasks: Tasks) => void;
  profiles: ModelProfile[];
}

/**
 * One row per task; tiered tasks get a cell per complexity tier, the others a
 * single list. Each cell is an ordered list of profiles: the first is tried
 * first and the rest are its fallback chain. On narrow screens each task is a
 * card with its cells stacked.
 */
export function PolicyMatrix({ tasks, onChange, profiles }: PolicyMatrixProps) {
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const warnings = policyWarnings(tasks, byId).filter((w) => w.kind !== "context-spread");
  const [announcement, setAnnouncement] = useState("");

  const setCell = (task: TaskKind, tier: ComplexityTier, ids: string[]) => {
    const route = { ...(tasks[task] ?? emptyRoute()), [tier]: ids };
    onChange(normalizeTasks({ ...tasks, [task]: route }));
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-[13px] text-subtle">
        Each list is tried in order: the first model answers and the rest are the fallback chain, used when it errors, hits a rate limit or times out. If every
        model in a tier fails, the next tier up is tried. Reorder with the arrows or Alt+↑/↓.
      </p>
      {warnings.length > 0 && (
        <ul aria-label="Warnings" className="m-0 flex list-none flex-col gap-1.5 p-0">
          {warnings.map((w, i) => (
            <li key={i} className="flex items-start gap-2 rounded-panel border border-line bg-surface px-3.5 py-2.5 text-[13px]">
              <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
              <span>{warningText(w)}</span>
            </li>
          ))}
        </ul>
      )}
      {profiles.length === 0 && (
        <p role="status" className="m-0 rounded-panel border border-line bg-surface px-3.5 py-2.5 text-[13px]">
          There are no model profiles yet. <Link to="/models/profiles">Add some</Link> to fill this policy.
        </p>
      )}
      <div className="@container flex flex-col gap-3">
        {TASKS.map((task) => (
          <Card key={task} className="flex flex-col gap-3 p-3.5 @[880px]:grid @[880px]:grid-cols-[200px_minmax(0,1fr)] @[880px]:gap-4 @[880px]:p-4">
            <div className="flex flex-col gap-0.5">
              <h3 className="m-0 text-[14px] font-semibold">{TASK_INFO[task].label}</h3>
              <p className="m-0 text-[12.5px] text-subtle">{TASK_INFO[task].description}</p>
              {!hasEntry(tasks, task) && task !== "chat" && <p className="m-0 mt-1 text-[12px] text-subtle">No models of its own: it uses Chat's.</p>}
            </div>
            <div className={cn("grid grid-cols-1 gap-2", isTiered(task) && "@[640px]:grid-cols-3")}>
              {cellsFor(task).map((tier) => (
                <CellEditor
                  key={tier}
                  task={task}
                  tier={tier}
                  tasks={tasks}
                  profiles={profiles}
                  byId={byId}
                  onChange={(ids) => setCell(task, tier, ids)}
                  announce={setAnnouncement}
                />
              ))}
            </div>
          </Card>
        ))}
      </div>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}

function cellName(task: TaskKind, tier: ComplexityTier) {
  return isTiered(task) ? `${TASK_INFO[task].label} · ${COMPLEXITY_LABEL[tier]}` : TASK_INFO[task].label;
}

interface CellProps {
  task: TaskKind;
  tier: ComplexityTier;
  tasks: Tasks;
  profiles: ModelProfile[];
  byId: ReadonlyMap<string, ModelProfile>;
  onChange: (ids: string[]) => void;
  announce: (s: string) => void;
}

function CellEditor({ task, tier, tasks, profiles, byId, onChange, announce }: CellProps) {
  const ids = tasks[task]?.[tier] ?? [];
  const resolved = resolveCell(tasks, task, tier, byId);
  const spread = contextSpread(ids, byId);
  return (
    <ProfileListEditor
      name={cellName(task, tier)}
      heading={isTiered(task) ? COMPLEXITY_LABEL[tier] : undefined}
      ids={ids}
      profiles={profiles}
      byId={byId}
      onChange={onChange}
      announce={announce}
      needsTools={task === "tool-use"}
    >
      <EffectiveNote task={task} tier={tier} hasOwn={ids.length > 0} resolved={resolved} />
      {spread && (
        <p className="m-0 flex items-start gap-1.5 px-1 text-[12px]">
          <Icon.Alert size={14} className="mt-px shrink-0 text-danger" />
          <span>
            Context windows differ a lot ({tokens(spread.smallest.contextTokens)} to {tokens(spread.largest.contextTokens)}). Compaction is planned against the smallest.
          </span>
        </p>
      )}
    </ProfileListEditor>
  );
}

export interface ProfileListEditorProps {
  /** Names the list in labels and announcements, e.g. "Chat · Simple". */
  name: string;
  /** Shown above the list. */
  heading?: ReactNode;
  ids: readonly string[];
  profiles: ModelProfile[];
  byId: ReadonlyMap<string, ModelProfile>;
  onChange: (ids: string[]) => void;
  announce: (s: string) => void;
  /** Flags profiles without tool support. */
  needsTools?: boolean;
  /** Read only: the list shows, the controls do not. */
  disabled?: boolean;
  /** Notes shown between the list and the picker. */
  children?: ReactNode;
}

/**
 * An ordered list of profiles, the first tried first and the rest its fallback chain, with controls to
 * reorder (arrows or Alt+↑/↓), remove and add. Used by each policy matrix cell and each simple tier.
 */
export function ProfileListEditor({ name, heading, ids, profiles, byId, onChange, announce, needsTools, disabled, children }: ProfileListEditorProps) {
  const sectionRef = useRef<HTMLElement>(null);
  /**
   * Where focus goes after a change re-renders the cell: a row's control, or
   * the picker. The picker is gone once the cell is full or every profile is
   * listed, and the list is gone once it is empty, so each falls back to the other,
   * and to the cell itself when neither is left.
   */
  const pendingFocus = useRef<{ id: string; control: "up" | "down" | "remove" } | { add: true; id?: string } | null>(null);

  useEffect(() => {
    const p = pendingFocus.current;
    if (!p) return;
    pendingFocus.current = null;
    const section = sectionRef.current;
    if (!section) return;
    const picker = () => section.querySelector<HTMLElement>("[data-control=add] select");
    const row = (id: string | undefined) => (id === undefined ? null : section.querySelector<HTMLElement>(`[data-profile="${CSS.escape(id)}"]`));
    const btn = (r: HTMLElement | null, c: string) => r?.querySelector<HTMLElement>(`button[data-control="${c}"]:not(:disabled)`);
    if ("add" in p) {
      (picker() ?? btn(row(p.id), "remove") ?? section).focus();
      return;
    }
    const r = row(p.id);
    (btn(r, p.control) ?? btn(r, p.control === "up" ? "down" : "up") ?? btn(r, "remove") ?? picker() ?? section).focus();
  });

  const label = (id: string) => byId.get(id)?.label ?? id;
  const move = (i: number, to: number, control: "up" | "down") => {
    if (to < 0 || to >= ids.length) return;
    pendingFocus.current = { id: ids[i]!, control };
    onChange(moveItem([...ids], i, to));
    announce(`${label(ids[i]!)} moved to position ${to + 1} of ${ids.length} in ${name}.`);
  };
  const remove = (i: number) => {
    const next = ids[i + 1] ?? ids[i - 1];
    pendingFocus.current = next ? { id: next, control: "remove" } : { add: true };
    onChange(ids.filter((_, j) => j !== i));
    announce(`Removed ${label(ids[i]!)} from ${name}.`);
  };
  const add = (id: string) => {
    if (!id || ids.includes(id) || ids.length >= MAX_PER_CELL) return;
    pendingFocus.current = { add: true, id };
    onChange([...ids, id]);
    announce(`Added ${label(id)} to ${name}.`);
  };
  const onRowKey = (i: number) => (e: KeyboardEvent<HTMLLIElement>) => {
    if (disabled || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    move(i, e.key === "ArrowUp" ? i - 1 : i + 1, e.key === "ArrowUp" ? "up" : "down");
  };

  const available = profiles.filter((p) => !ids.includes(p.id));

  return (
    <section ref={sectionRef} tabIndex={-1} aria-label={name} className="flex min-w-0 flex-col gap-1.5 rounded-control border border-line bg-ground p-2">
      {heading && <h4 className="m-0 px-1 label-caps">{heading}</h4>}
      {ids.length > 0 && (
        <ol aria-label={`${name} models`} className="m-0 flex list-none flex-col gap-1 p-0">
          {ids.map((id, i) => {
            const p = byId.get(id);
            return (
              <li
                key={id}
                data-profile={id}
                onKeyDown={onRowKey(i)}
                className={cn("flex items-center gap-1.5 rounded-control border border-line bg-surface py-1 pl-2 pr-0.5", (!p || !p.enabled) && "text-subtle")}
              >
                <span className="shrink-0 text-center font-mono text-[11.5px] text-subtle" aria-hidden="true">
                  {i + 1}/{ids.length}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[13px] font-medium">{p?.label ?? "Missing profile"}</span>
                  <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-subtle" title={p?.model ?? id}>
                    {p ? (
                      <>
                        <span className="shrink-0">{MODEL_TIER_LABEL[p.tier]}</span>
                        <span className="shrink-0 font-mono">{tokens(p.contextTokens)}</span>
                        <span className="sr-only">{p.model}</span>
                      </>
                    ) : (
                      <Mono className="truncate">{id}</Mono>
                    )}
                  </span>
                  <span className="sr-only">{i === 0 ? "Tried first." : `Fallback ${i}.`}</span>
                  {(p && !p.enabled) || (needsTools && p && !p.supports.tools) ? (
                    <span className="mt-0.5 flex flex-wrap gap-1">
                      {!p.enabled && <Pill tone="idle">Off: skipped</Pill>}
                      {needsTools && !p.supports.tools && <Pill tone="danger">No tools</Pill>}
                    </span>
                  ) : null}
                </span>
                {!disabled && (
                  <span className="flex shrink-0 items-center">
                    <IconButton data-control="up" size="sm" label={`Move ${label(id)} up in ${name}`} disabled={i === 0} onClick={() => move(i, i - 1, "up")}>
                      <Icon.ChevronDown size={14} className="rotate-180" />
                    </IconButton>
                    <IconButton data-control="down" size="sm" label={`Move ${label(id)} down in ${name}`} disabled={i === ids.length - 1} onClick={() => move(i, i + 1, "down")}>
                      <Icon.ChevronDown size={14} />
                    </IconButton>
                    <IconButton data-control="remove" size="sm" label={`Remove ${label(id)} from ${name}`} onClick={() => remove(i)}>
                      <Icon.Close size={14} />
                    </IconButton>
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {children}
      {!disabled && ids.length < MAX_PER_CELL && available.length > 0 && (
        <div data-control="add">
          <Select aria-label={`Add a model to ${name}`} value="" onChange={(e) => add(e.target.value)} className="[&_select]:h-8 [&_select]:bg-surface [&_select]:text-[13px]">
            <option value="">+ Add a model…</option>
            {available.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
                {p.enabled ? "" : " (off)"}
              </option>
            ))}
          </Select>
        </div>
      )}
    </section>
  );
}

/** What actually happens for this cell when its own list gives nothing. */
function EffectiveNote({ task, tier, hasOwn, resolved }: { task: TaskKind; tier: ComplexityTier; hasOwn: boolean; resolved: ReturnType<typeof resolveCell> }) {
  if (!resolved.borrowed && resolved.profiles.length > 0) return null;
  let text: string;
  if (resolved.profiles.length === 0) {
    text = "Nothing in this policy covers it: the bot's pinned model is used. Without one it fails, unless the workspace has no provider of its own yet (then the built-in demo model answers).";
  } else {
    const from = resolved.task !== task ? `Chat · ${COMPLEXITY_LABEL[resolved.tier]}` : COMPLEXITY_LABEL[resolved.tier];
    text = `Uses ${from}: ${resolved.profiles.map((p) => p.label).join(", ")}.`;
  }
  return (
    <p data-testid={`effective-${task}-${tier}`} className="m-0 px-1 text-[12px] text-subtle">
      {hasOwn ? "Every model here is off. " : "Empty. "}
      {text}
    </p>
  );
}
