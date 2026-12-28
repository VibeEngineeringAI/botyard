/** Starting points for the New bot dialog, and what it hands to the full form. */
import type { HistoryState } from "@tanstack/react-router";
import type { Bot } from "@botyard/core";
import { quickDraftState, readQuickDraft, type BotDraft, type QuickDraft } from "./botForm.ts";

/** The role is stored on the bot, so it already knows the area when it asks what it is for. */
export interface Starter {
  role: string;
  name: string;
}

export const STARTERS: readonly Starter[] = [
  { role: "Research", name: "Scout" },
  { role: "Writing", name: "Quill" },
  { role: "Coding", name: "Patch" },
  { role: "Planning", name: "Compass" },
  { role: "Everyday help", name: "Sidekick" },
];

/** The starter's name, numbered when a bot already has it: names must be unique. */
export function suggestName(starter: Starter, bots: readonly Pick<Bot, "name">[]): string {
  const taken = new Set(bots.map((b) => b.name.trim().toLowerCase()));
  let name = starter.name;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${starter.name} ${n}`;
  return name;
}

/** Picks a starter, or clears it when it is already picked. A name the person typed is kept. */
export function toggleStarter(draft: BotDraft, starter: Starter, bots: readonly Pick<Bot, "name">[], typed: boolean): BotDraft {
  const next = draft.role === starter.role ? undefined : starter;
  return { ...draft, role: next?.role ?? "", name: typed ? draft.name : next ? suggestName(next, bots) : "" };
}

export type NewBotSeed = Partial<QuickDraft & Pick<BotDraft, "role">>;

const ROLE_KEY = "newBotRole";

export function newBotState(draft: BotDraft): HistoryState {
  const state: HistoryState & { [ROLE_KEY]?: string } = { ...quickDraftState(draft), ...(draft.role && { [ROLE_KEY]: draft.role }) };
  return state;
}

/** Like `readQuickDraft`, drops anything it does not expect: history state outlives the page and the app version. */
export function readNewBotState(state: unknown): NewBotSeed | undefined {
  const quick = readQuickDraft(state);
  if (!quick) return undefined;
  const role = (state as Record<string, unknown>)[ROLE_KEY];
  return STARTERS.some((s) => s.role === role) ? { ...quick, role: role as string } : quick;
}
