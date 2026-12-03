import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { ModelPolicy, ModelProfile, SimplePolicySlots } from "@botyard/core";
import { buildTasksFromSimpleSlots, inspectSimpleSlots } from "@botyard/core/rules";
import { Card, Icon } from "../../ui/index.ts";
import { enabledProfiles, normalizeTasks, policyWarnings, warningText } from "./logic.ts";
import { ProfileListEditor } from "./PolicyMatrix.tsx";

type Tasks = ModelPolicy["tasks"];
export type SimpleSlot = keyof SimplePolicySlots;

export const SLOT_INFO: Record<SimpleSlot, { label: string; description: string }> = {
  fast: { label: "Fast", description: "Simple turns, and the quick background work: titles, summaries, picking who answers in a group, and reviews." },
  standard: { label: "Everyday", description: "Standard chat turns, turns that use tools, and unattended routine and webhook runs." },
  complex: { label: "Heavy", description: "Complex reasoning, and writing a bot's instructions." },
  voice: { label: "Voice", description: "Optional. A live audio model (OpenAI Realtime, Gemini Live, Grok Voice) for voice conversations." },
};

const SLOTS: readonly SimpleSlot[] = ["fast", "standard", "complex", "voice"];

/** The tasks the three tiers stand for, built the way the server's quick setup builds them. */
export function tasksFromSlots(slots: SimplePolicySlots): Tasks {
  return normalizeTasks(buildTasksFromSimpleSlots(slots));
}

/** Whether `tasks` holds per-task choices the three tiers cannot show. */
export function hasPerTaskChoices(tasks: Tasks): boolean {
  return inspectSimpleSlots(tasks).customized;
}

const same = (a: Tasks, b: Tasks) => JSON.stringify(normalizeTasks(a)) === JSON.stringify(normalizeTasks(b));

/**
 * Which other tier answers for an empty one, following `buildTasksFromSimpleSlots`:
 * Fast and Heavy borrow Everyday's, Everyday borrows Fast's, and each then the remaining one.
 */
function borrowedFrom(slot: SimpleSlot, slots: SimplePolicySlots): SimpleSlot | undefined {
  const order: Record<SimpleSlot, SimpleSlot[]> = { fast: ["standard", "complex"], standard: ["fast", "complex"], complex: ["standard", "fast"], voice: [] };
  return order[slot].find((other) => (slots[other] ?? []).length > 0);
}

/** The next tier tried when every model of this one fails. */
const NEXT_UP: Partial<Record<SimpleSlot, SimpleSlot>> = { fast: "standard", standard: "complex" };

export interface SimplePolicyFormProps {
  tasks: Tasks;
  onChange: (tasks: Tasks) => void;
  profiles: ModelProfile[];
  /** Read only: shows the tiers without controls (a policy with per-task choices, until the admin opts in). */
  disabled?: boolean;
}

/**
 * Fast / Everyday / Heavy (and an optional Voice) instead of ten tasks by three tiers. Each tier is an
 * ordered list of profiles; editing one rebuilds the policy's whole task matrix from the four lists.
 */
export function SimplePolicyForm({ tasks, onChange, profiles, disabled }: SimplePolicyFormProps) {
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const [announcement, setAnnouncement] = useState("");
  // Reading tiers back from tasks loses an emptied tier (it is filled from another), so the tiers last
  // edited here are kept for as long as the tasks are still the ones they built.
  const last = useRef<{ slots: SimplePolicySlots; tasks: Tasks } | undefined>(undefined);
  const slots = last.current && same(last.current.tasks, tasks) ? last.current.slots : inspectSimpleSlots(tasks).slots;
  const warnings = policyWarnings(tasks, byId).filter((w) => w.kind !== "context-spread");

  const setSlot = (slot: SimpleSlot, ids: string[]) => {
    const next: SimplePolicySlots = { ...slots, [slot]: ids };
    if (!next.voice?.length) delete next.voice;
    const built = tasksFromSlots(next);
    last.current = { slots: next, tasks: built };
    onChange(built);
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-[13px] text-subtle">
        Pick models for three kinds of work. Each list is tried in order: the first model answers and the rest are its fallbacks, used when it errors, hits a rate
        limit or times out. Reorder with the arrows or Alt+↑/↓.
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
          There are no model profiles yet. <Link to="/models/profiles">Add some</Link>, or use Quick setup models on a provider.
        </p>
      )}
      <div className="@container grid grid-cols-1 gap-3">
        {SLOTS.map((slot) => {
          const ids = slots[slot] ?? [];
          return (
            <Card key={slot} className="flex flex-col gap-3 p-3.5 @[880px]:grid @[880px]:grid-cols-[200px_minmax(0,1fr)] @[880px]:gap-4 @[880px]:p-4">
              <div className="flex flex-col gap-0.5">
                <h3 className="m-0 text-[14px] font-semibold">{SLOT_INFO[slot].label}</h3>
                <p className="m-0 text-[12.5px] text-subtle">{SLOT_INFO[slot].description}</p>
              </div>
              <ProfileListEditor
                name={SLOT_INFO[slot].label}
                ids={ids}
                profiles={profiles}
                byId={byId}
                onChange={(next) => setSlot(slot, next)}
                announce={setAnnouncement}
                needsTools={slot === "standard"}
                disabled={disabled}
              >
                <SlotNote slot={slot} slots={slots} byId={byId} />
              </ProfileListEditor>
            </Card>
          );
        })}
      </div>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}

/** What this tier will actually do: its fallback chain, or which tier stands in when it has none. */
function SlotNote({ slot, slots, byId }: { slot: SimpleSlot; slots: SimplePolicySlots; byId: ReadonlyMap<string, ModelProfile> }) {
  const ids = slots[slot] ?? [];
  const on = enabledProfiles(ids, byId);
  let text: string | undefined;
  if (on.length > 0) {
    const next = NEXT_UP[slot];
    const chain = on.map((p) => p.label).join(" → ");
    text = `Tries ${chain}.${next && (slots[next] ?? []).length ? ` If they all fail, ${SLOT_INFO[next].label}'s models are tried next.` : ""}`;
  } else if (ids.length) {
    text = "Every model here is off, so this tier is skipped.";
  } else if (slot !== "voice") {
    const from = borrowedFrom(slot, slots);
    text = from
      ? `Empty. Uses ${SLOT_INFO[from].label}'s models.`
      : "Empty. Nothing in this policy covers it: the bot's pinned model is used. Without one it fails, unless the workspace has no provider of its own yet (then the built-in demo model answers).";
  }
  if (!text) return null;
  return (
    <p data-testid={`slot-note-${slot}`} className="m-0 px-1 text-[12px] text-subtle">
      {text}
    </p>
  );
}
