/**
 * Pure helpers for the Models and Routing screens: the resolution rule from
 * management.ts (what a policy cell actually uses), the editor's warnings, and
 * the plain-language labels for tasks, tiers, reasons and signals.
 */
import type { Bot, ComplexityReason, ComplexitySignals, ComplexityTier, ListPrice, ModelPolicy, ModelProfile, ModelTier, TaskKind, TaskRoute, TokenPrice } from "@botyard/core";
import { TIERED_TASKS } from "@botyard/core/rules";
import { COMPLEXITY_ORDER } from "@botyard/core/rules";

export const TASKS: readonly TaskKind[] = ["chat", "tool-use", "unattended", "summarize", "title", "classify", "route", "review", "instruct", "voice"];

export const TASK_INFO: Record<TaskKind, { label: string; description: string }> = {
  chat: { label: "Chat", description: "Answering a person in a direct or group chat." },
  "tool-use": { label: "Tool use", description: "A turn where the bot uses its computer, skills or MCP tools." },
  unattended: { label: "Unattended", description: "Routine and webhook runs, and messages between bots, with nobody watching." },
  summarize: { label: "Summarize", description: "Writing the summary that stands in for older messages in a long conversation." },
  title: { label: "Title", description: "Naming a new conversation." },
  classify: { label: "Classify", description: "The judge that rates how hard a turn is, when the settings below ask for it." },
  route: { label: "Route", description: "Choosing which bot answers in a group chat." },
  review: { label: "Review", description: "The periodic check: do a bot's instructions or a long chat's history need rewriting? Best on a small model with a decisions endpoint." },
  instruct: { label: "Write instructions", description: "Writing a bot's instructions from what its manager told it." },
  voice: { label: "Voice", description: "Live audio-to-audio conversations with a bot (OpenAI Realtime, Gemini Live, xAI Grok Voice)." },
};

export const COMPLEXITY_LABEL: Record<ComplexityTier, string> = { simple: "Simple", standard: "Standard", complex: "Complex" };
export const MODEL_TIER_LABEL: Record<ModelTier, string> = { small: "Small", medium: "Medium", large: "Large" };

export const isTiered = (task: TaskKind) => TIERED_TASKS.includes(task);

/** The cells the editor shows for a task: three tiers for tiered tasks, the `standard` list for the others. */
export function cellsFor(task: TaskKind): readonly ComplexityTier[] {
  return isTiered(task) ? COMPLEXITY_ORDER : ["standard"];
}

/** Tiers to look at for `tier`, in order: the tier itself, then the nearest, higher first. */
export function tierSearchOrder(tier: ComplexityTier): ComplexityTier[] {
  const i = COMPLEXITY_ORDER.indexOf(tier);
  const rest = COMPLEXITY_ORDER.filter((t) => t !== tier).sort((a, b) => {
    const da = Math.abs(COMPLEXITY_ORDER.indexOf(a) - i);
    const db = Math.abs(COMPLEXITY_ORDER.indexOf(b) - i);
    return da - db || COMPLEXITY_ORDER.indexOf(b) - COMPLEXITY_ORDER.indexOf(a);
  });
  return [tier, ...rest];
}

export interface Resolved {
  /** Enabled profiles that would be tried, in order. Empty when the policy offers nothing. */
  profiles: ModelProfile[];
  /** Which task's entry supplied them (the task itself, or `chat` when the task has no entry). */
  task: TaskKind;
  /** Which tier's list supplied them. */
  tier: ComplexityTier;
  /** True when the list came from somewhere other than this exact cell. */
  borrowed: boolean;
}

/**
 * What a (task, tier) cell resolves to, following the rule in management.ts:
 * that tier's enabled profiles in order; if none, the nearest tier with any
 * (higher first); if the task has no entry at all, the `chat` entry. Tasks that
 * are not tiered use the `standard` list only.
 */
export function resolveCell(
  tasks: ModelPolicy["tasks"],
  task: TaskKind,
  tier: ComplexityTier,
  profiles: ReadonlyMap<string, ModelProfile>,
): Resolved {
  const own = hasEntry(tasks, task) ? tasks[task] : undefined;
  const route = own ?? tasks.chat;
  const source: TaskKind = own ? task : "chat";
  const tiered = isTiered(task);
  const asked: ComplexityTier = tiered ? tier : "standard";
  const order = tiered ? tierSearchOrder(tier) : (["standard"] as ComplexityTier[]);
  if (route) {
    for (const t of order) {
      const found = enabledProfiles(route[t], profiles);
      if (found.length) return { profiles: found, task: source, tier: t, borrowed: source !== task || t !== asked };
    }
  }
  return { profiles: [], task: source, tier: asked, borrowed: source !== task };
}

export function enabledProfiles(ids: readonly string[] | undefined, profiles: ReadonlyMap<string, ModelProfile>): ModelProfile[] {
  return (ids ?? []).flatMap((id) => {
    const p = profiles.get(id);
    return p?.enabled ? [p] : [];
  });
}

/**
 * Whether a task has models of its own. An entry with nothing in the lists the task reads (its cells)
 * counts as none and the task uses Chat's, the same rule the server routes by.
 */
export function hasEntry(tasks: ModelPolicy["tasks"], task: TaskKind): boolean {
  const r = tasks[task];
  return Boolean(r && cellsFor(task).some((tier) => r[tier]?.length));
}

/** Drops task entries with nothing the task reads, so "no entry" (use chat) is what the server sees. */
export function normalizeTasks(tasks: ModelPolicy["tasks"]): ModelPolicy["tasks"] {
  const out: ModelPolicy["tasks"] = {};
  for (const task of TASKS) {
    const r = tasks[task];
    if (!r || !hasEntry(tasks, task)) continue;
    // Light tasks read `standard` only; lists elsewhere would be kept but never used.
    out[task] = isTiered(task) ? { simple: [...(r.simple ?? [])], standard: [...(r.standard ?? [])], complex: [...(r.complex ?? [])] } : { ...emptyRoute(), standard: [...r.standard] };
  }
  return out;
}

export function emptyRoute(): TaskRoute {
  return { simple: [], standard: [], complex: [] };
}

export type PolicyWarning =
  | { kind: "no-models"; task: TaskKind }
  | { kind: "no-tools"; task: TaskKind; tier: ComplexityTier; profile: ModelProfile }
  | { kind: "context-spread"; task: TaskKind; tier: ComplexityTier; smallest: ModelProfile; largest: ModelProfile };

/** A cell's windows "differ a lot" when the largest is at least this many times the smallest. */
export const CONTEXT_SPREAD_RATIO = 2;

/** Everything in a policy an admin should look at before relying on it. */
export function policyWarnings(tasks: ModelPolicy["tasks"], profiles: ReadonlyMap<string, ModelProfile>): PolicyWarning[] {
  const out: PolicyWarning[] = [];
  for (const task of TIERED_TASKS) {
    if (COMPLEXITY_ORDER.every((tier) => resolveCell(tasks, task, tier, profiles).profiles.length === 0)) out.push({ kind: "no-models", task });
  }
  const seenNoTools = new Set<string>();
  for (const tier of COMPLEXITY_ORDER) {
    for (const p of resolveCell(tasks, "tool-use", tier, profiles).profiles) {
      if (!p.supports.tools && !seenNoTools.has(p.id)) {
        seenNoTools.add(p.id);
        out.push({ kind: "no-tools", task: "tool-use", tier, profile: p });
      }
    }
  }
  for (const task of TASKS) {
    for (const tier of cellsFor(task)) {
      const w = contextSpread(tasks[task]?.[tier], profiles);
      if (w) out.push({ kind: "context-spread", task, tier, ...w });
    }
  }
  return out;
}

export function contextSpread(ids: readonly string[] | undefined, profiles: ReadonlyMap<string, ModelProfile>): { smallest: ModelProfile; largest: ModelProfile } | undefined {
  const list = enabledProfiles(ids, profiles);
  if (list.length < 2) return undefined;
  const sorted = [...list].sort((a, b) => a.contextTokens - b.contextTokens);
  const smallest = sorted[0]!;
  const largest = sorted.at(-1)!;
  return largest.contextTokens >= smallest.contextTokens * CONTEXT_SPREAD_RATIO ? { smallest, largest } : undefined;
}

export function warningText(w: PolicyWarning): string {
  const task = TASK_INFO[w.task].label;
  switch (w.kind) {
    case "no-models":
      return `${task} has no enabled model at any tier. Bots fall back to their pinned model; without one they fail, unless the workspace has no provider of its own yet (then the built-in demo model answers).`;
    case "no-tools":
      return `${w.profile.label} is listed for tool use but does not support tools.`;
    case "context-spread":
      return `${task}${isTiered(w.task) ? ` · ${COMPLEXITY_LABEL[w.tier]}` : ""}: context windows range from ${tokens(w.smallest.contextTokens)} to ${tokens(w.largest.contextTokens)}. Compaction is planned against the smallest, so ${w.largest.label} gets no more context than ${w.smallest.label}.`;
  }
}

/** Where a score falls given the two thresholds. */
export function tierForScore(score: number, thresholds: { standard: number; complex: number }): ComplexityTier {
  if (score >= thresholds.complex) return "complex";
  if (score >= thresholds.standard) return "standard";
  return "simple";
}

// --- Plain phrases ----------------------------------------------------------

export const REASON_TEXT: Record<ComplexityReason, string> = {
  "pinned-by-admin": "An admin pinned this tier",
  "complexity-disabled": "Complexity routing is off, so every turn is standard",
  "long-request": "The request is long",
  "contains-code": "The request contains code",
  "has-attachment": "The request has an attachment",
  "multi-step-request": "The request asks for several steps",
  "heavy-tool-use": "Recent turns used many tools",
  "tool-failures": "Recent tool calls failed",
  "user-dissatisfied": "The person was not happy with the last answer",
  "previous-answer-incomplete": "The previous answer stopped early or failed",
  "history-suggests-harder": "Earlier conversations with this bot were harder",
  "history-suggests-easier": "Earlier conversations with this bot were easier",
  "judge-raised": "The judge model rated it harder",
  "judge-lowered": "The judge model rated it easier",
  "held-by-step-down-rule": "Held at the higher tier until enough easier turns in a row",
  "short-simple-request": "A short, simple request",
};

export function reasonText(r: string): string {
  return (REASON_TEXT as Record<string, string>)[r] ?? r;
}

const yesNo = (b: boolean) => (b ? "Yes" : "No");

/** Every signal as a labelled fact, in a stable order. */
export function signalFacts(s: ComplexitySignals): [string, string][] {
  const facts: [string, string][] = [
    ["Request length", `${s.requestChars.toLocaleString()} characters`],
    ["Contains code", yesNo(s.hasCode)],
    ["Has an attachment", yesNo(s.hasAttachment)],
    ["Asks for several steps", yesNo(s.multiStep)],
    ["Recent tool calls", String(s.recentToolCalls)],
    ["Recent tool failures", String(s.recentToolFailures)],
    ["Person unhappy with last answer", yesNo(s.dissatisfaction)],
    ["Previous answer incomplete", yesNo(s.previousIncomplete)],
    ["Recent conversations", s.recentConversationTiers.length ? s.recentConversationTiers.map((t) => COMPLEXITY_LABEL[t]).join(", ") : "None"],
    ["Recent escalation rate", `${Math.round(s.recentEscalationRate * 100)}%`],
  ];
  if (s.judgeScore !== undefined) facts.push(["Judge score", s.judgeScore.toFixed(2)]);
  return facts;
}

export const METHOD_TEXT: Record<string, string> = {
  pinned: "Pinned by an admin",
  disabled: "Complexity routing off",
  heuristic: "Scored from the signals",
  judge: "Scored with the judge model",
};

// --- Numbers ----------------------------------------------------------------

/** 128000 -> "128k", 1048576 -> "1M". */
export function tokens(n: number): string {
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1000) return `${trim(n / 1000)}k`;
  return String(n);
}

function trim(n: number): string {
  return String(Math.round(n * 10) / 10);
}

export function usd(n: number | undefined): string {
  if (n === undefined) return "—";
  if (n === 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

/** Price per million tokens as typed by an admin: "3", "0.25". */
export function perMTok(n: number): string {
  return `$${String(Math.round(n * 1000) / 1000)}`;
}

/** A published price in words: "$8 in, $0.40 cached, $40 out (more for prompts over 272k tokens)". */
export function priceText(price: TokenPrice & { long?: ListPrice["long"] }): string {
  const cached = price.cacheReadPerMTok !== undefined ? `, ${perMTok(price.cacheReadPerMTok)} cached` : "";
  const long = price.long ? ` (more for prompts over ${tokens(price.long.aboveInputTokens)} tokens)` : "";
  return `${perMTok(price.inputPerMTok)} in${cached}, ${perMTok(price.outputPerMTok)} out${long}`;
}

/**
 * The policy that routes a bot, as the server picks it: its own if that still exists, else the workspace
 * default. A pinned model does not opt a bot out: behind a policy it is only the last resort.
 */
export function effectivePolicy(bot: Pick<Bot, "modelPolicyId">, policies: readonly ModelPolicy[]): ModelPolicy | undefined {
  return policies.find((p) => p.id === bot.modelPolicyId) ?? policies.find((p) => p.isDefault);
}

/**
 * The policy list with `policy` as this page knows it: newer than a list that may still be refetching
 * (just created, just saved, just made the default, which unsets the old default).
 */
export function withPolicy(policies: readonly ModelPolicy[], policy: ModelPolicy): ModelPolicy[] {
  const others = policies.filter((p) => p.id !== policy.id).map((p) => (policy.isDefault && p.isDefault ? { ...p, isDefault: false } : p));
  return [...others, policy];
}

/** Which policies list a profile anywhere. */
export function policiesUsing(profileId: string, policies: readonly ModelPolicy[]): ModelPolicy[] {
  return policies.filter((p) => Object.values(p.tasks).some((r) => r && (r.simple.includes(profileId) || r.standard.includes(profileId) || r.complex.includes(profileId))));
}
