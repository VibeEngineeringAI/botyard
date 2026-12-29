/**
 * Recommended model presets per first-party provider kind and the simplified
 * 3-slot policy mapping (Fast / Everyday / Heavy) used by both server quick-setup
 * and the web policy editor.
 */
import type { ProviderKind } from "./domain.ts";
import type { ModelPolicy, ModelTier, TaskKind } from "./management.ts";

export interface PresetModelSpec {
  /** Model slug as the provider names it. */
  model: string;
  /** Short human-friendly label shown to admins. */
  label: string;
  tier: ModelTier;
  contextTokens: number;
  supports: { tools: boolean; images: boolean; reasoning: boolean };
}

export interface ProviderPreset {
  kind: Exclude<ProviderKind, "mock" | "openai-compatible">;
  /** Fast, inexpensive model for simple turns and background/light tasks (title, classify, route, summarize, review). */
  fast: PresetModelSpec;
  /** Balanced default for everyday chat, tool use, and unattended runs. */
  standard: PresetModelSpec;
  /** High-capability model for complex turns and instruction writing. */
  complex: PresetModelSpec;
}

// Savant handles all text tiers. Snap only answers structured decision questions.
const savant: PresetModelSpec = {
  model: "subq-savant-1.5", label: "SubQ Savant 1.5", tier: "medium", contextTokens: 4_000_000,
  supports: { tools: true, images: true, reasoning: true },
};

export const PROVIDER_PRESETS: Record<ProviderPreset["kind"], ProviderPreset> = {
  subq: { kind: "subq", fast: savant, standard: savant, complex: savant },
  anthropic: {
    kind: "anthropic",
    fast: { model: "claude-haiku-5-5", label: "Claude Haiku 5.5", tier: "small", contextTokens: 200_000, supports: { tools: true, images: true, reasoning: false } },
    standard: { model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tier: "medium", contextTokens: 200_000, supports: { tools: true, images: true, reasoning: true } },
    complex: { model: "claude-opus-5-5", label: "Claude Opus 5.5", tier: "large", contextTokens: 200_000, supports: { tools: true, images: true, reasoning: true } },
  },
  openai: {
    kind: "openai",
    fast: { model: "gpt-6-luna", label: "GPT-6 Luna", tier: "small", contextTokens: 200_000, supports: { tools: true, images: true, reasoning: false } },
    standard: { model: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "medium", contextTokens: 272_000, supports: { tools: true, images: true, reasoning: true } },
    complex: { model: "gpt-6.2-astra", label: "GPT-6.2 Astra", tier: "large", contextTokens: 272_000, supports: { tools: true, images: true, reasoning: true } },
  },
  google: {
    kind: "google",
    fast: { model: "gemini-2.5-flash", label: "Gemini 2.5 Flash", tier: "small", contextTokens: 1_000_000, supports: { tools: true, images: true, reasoning: true } },
    standard: { model: "gemini-2.5-pro", label: "Gemini 2.5 Pro", tier: "medium", contextTokens: 1_000_000, supports: { tools: true, images: true, reasoning: true } },
    complex: { model: "gemini-2.5-pro", label: "Gemini 2.5 Pro", tier: "large", contextTokens: 1_000_000, supports: { tools: true, images: true, reasoning: true } },
  },
  xai: {
    kind: "xai",
    fast: { model: "grok-5-fast", label: "Grok 5 Fast", tier: "small", contextTokens: 131_072, supports: { tools: true, images: true, reasoning: false } },
    standard: { model: "grok-5", label: "Grok 5", tier: "medium", contextTokens: 131_072, supports: { tools: true, images: true, reasoning: true } },
    complex: { model: "grok-5", label: "Grok 5", tier: "large", contextTokens: 131_072, supports: { tools: true, images: true, reasoning: true } },
  },
  openrouter: {
    kind: "openrouter",
    fast: { model: "openrouter/auto", label: "OpenRouter Auto", tier: "medium", contextTokens: 128_000, supports: { tools: true, images: true, reasoning: false } },
    standard: { model: "openrouter/auto", label: "OpenRouter Auto", tier: "medium", contextTokens: 128_000, supports: { tools: true, images: true, reasoning: false } },
    complex: { model: "openrouter/auto", label: "OpenRouter Auto", tier: "medium", contextTokens: 128_000, supports: { tools: true, images: true, reasoning: false } },
  },
};

export function providerPresetFor(kind: ProviderKind): ProviderPreset | undefined {
  if (kind === "mock" || kind === "openai-compatible") return undefined;
  return PROVIDER_PRESETS[kind];
}

/** Unique preset specs for a provider kind (deduplicated when two tiers share a model slug). */
export function uniquePresetSpecs(preset: ProviderPreset): PresetModelSpec[] {
  const seen = new Set<string>();
  const out: PresetModelSpec[] = [];
  for (const spec of [preset.fast, preset.standard, preset.complex]) {
    if (seen.has(spec.model)) continue;
    seen.add(spec.model);
    out.push(spec);
  }
  return out;
}

/** The simplified 3-slot policy model (+ optional voice). */
export interface SimplePolicySlots {
  /** Simple turns and background/light tasks (title, classify, route, summarize, review). */
  fast: string[];
  /** Standard chat, tool use, and unattended runs. */
  standard: string[];
  /** Complex turns and writing bot instructions. */
  complex: string[];
  /** Live audio conversations (optional). */
  voice?: string[];
}

const LIGHT_FAST_TASKS: readonly TaskKind[] = ["summarize", "title", "classify", "route", "review"];
const HEAVY_LIGHT_TASKS: readonly TaskKind[] = ["instruct"];

function dedupe(ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * Maps the simplified Fast / Everyday / Heavy (+ optional Voice) slots onto
 * the full 10-task `ModelPolicy["tasks"]` matrix. Preserves nothing outside
 * these canonical assignments so Simple mode stays predictable and clean.
 */
export function buildTasksFromSimpleSlots(slots: SimplePolicySlots): ModelPolicy["tasks"] {
  const fast = dedupe(slots.fast);
  const standard = dedupe(slots.standard);
  const complex = dedupe(slots.complex);
  const voice = dedupe(slots.voice ?? []);
  const fallbackStandard = standard.length ? standard : fast.length ? fast : complex;
  const fallbackFast = fast.length ? fast : fallbackStandard;
  const fallbackComplex = complex.length ? complex : fallbackStandard;

  const tasks: ModelPolicy["tasks"] = {};
  if (fallbackStandard.length) {
    tasks.chat = {
      simple: fallbackFast,
      standard: fallbackStandard,
      complex: fallbackComplex,
    };
    tasks["tool-use"] = {
      simple: fallbackFast,
      standard: fallbackStandard,
      complex: fallbackComplex,
    };
    tasks.unattended = {
      simple: fallbackFast,
      standard: fallbackStandard,
      complex: fallbackComplex,
    };
    for (const task of LIGHT_FAST_TASKS) {
      tasks[task] = { simple: [], standard: fallbackFast, complex: [] };
    }
    for (const task of HEAVY_LIGHT_TASKS) {
      tasks[task] = { simple: [], standard: fallbackComplex, complex: [] };
    }
  }
  if (voice.length) {
    tasks.voice = { simple: [], standard: voice, complex: [] };
  }
  return tasks;
}

/**
 * Extracts Fast / Everyday / Heavy / Voice slots from a full `ModelPolicy["tasks"]`
 * and reports whether the matrix has per-task customizations beyond the simple mapping.
 */
export function inspectSimpleSlots(tasks: ModelPolicy["tasks"]): { slots: SimplePolicySlots; customized: boolean } {
  const chat = tasks.chat;
  const fast = dedupe(chat?.simple ?? tasks.title?.standard ?? []);
  const standard = dedupe(chat?.standard ?? []);
  const complex = dedupe(chat?.complex ?? tasks.instruct?.standard ?? []);
  const voice = dedupe(tasks.voice?.standard ?? []);
  const slots: SimplePolicySlots = { fast, standard, complex, ...(voice.length ? { voice } : {}) };

  const canonical = buildTasksFromSimpleSlots(slots);
  const eq = (a?: readonly string[], b?: readonly string[]) => {
    const aa = a ?? [];
    const bb = b ?? [];
    return aa.length === bb.length && aa.every((v, i) => v === bb[i]);
  };
  let customized = false;
  const allTasks = new Set([...Object.keys(tasks), ...Object.keys(canonical)]) as Set<TaskKind>;
  for (const task of allTasks) {
    const actual = tasks[task];
    const expected = canonical[task];
    if (!actual && !expected) continue;
    // Absent task in stored policy inherits chat; treat equivalent effective routes as non-customized.
    if (!actual && expected && task !== "voice") {
      const chatFallback = tasks.chat;
      if (task === "tool-use" || task === "unattended") {
        if (eq(chatFallback?.simple, expected.simple) && eq(chatFallback?.standard, expected.standard) && eq(chatFallback?.complex, expected.complex)) continue;
      } else {
        if (eq(chatFallback?.standard, expected.standard)) continue;
      }
    }
    if (!actual || !expected) {
      customized = true;
      break;
    }
    if (!eq(actual.simple, expected.simple) || !eq(actual.standard, expected.standard) || !eq(actual.complex, expected.complex)) {
      customized = true;
      break;
    }
  }
  return { slots, customized };
}
