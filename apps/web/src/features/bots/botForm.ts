/**
 * The bot editor's form model: a draft that holds what the inputs show
 * (numbers as strings, the cheap model behind a toggle), conversion to and
 * from the API's `Bot` / `BotInput`, client-side validation, and mapping of
 * server error messages onto fields.
 *
 * Model fields (`routing`, `modelPolicyId`, `pinnedTier`) are admin-only. For
 * members (`{ models: false }`) they are never read from the bot nor sent.
 */
import { DEFAULT_COMPUTER_DISK_MIB } from "@botyard/core/rules";
import type { HistoryState } from "@tanstack/react-router";
import type { ApprovalProfile, ApprovalRule, Bot, BotGlyph, BotInput, BotPatch, ComplexityTier, MemberBot, ModelRef, OpenRouterRouting, PublicProvider } from "@botyard/core";
import { ApiError, errorMessage } from "../../lib/api.ts";

/** Same palette the server assigns from, so new bots get distinct colours. */
export const BOT_COLORS = ["#3867C8", "#16856B", "#B95528", "#854FB2", "#B43567", "#267F94", "#927018", "#586274"] as const;
export const BOT_GLYPHS: BotGlyph[] = ["circle", "triangle", "square", "hex", "bars", "diamond", "ring", "cross"];
export const MAX_FALLBACKS = 8;
export const MAX_APPROVAL_RULES = 50;
export const MEMORY_CHOICES = [64, 128, 256, 512, 1024, 2048, 4096] as const;
/** Up to the server's default ceiling (BOTYARD_COMPUTER_MAX_DISK_MIB). A larger size set through the API still shows. */
export const DISK_CHOICES = [256, 512, 1024, 2048, 4096, 5120] as const;

/** Tools the server knows that a bot can be made to ask before using. */
export const KNOWN_TOOLS: { name: string; description: string }[] = [
  { name: "computer_exec", description: "Run a shell command on its computer" },
  { name: "computer_write_file", description: "Create or overwrite a file on its computer" },
  { name: "computer_show_image", description: "Show a screenshot or plot from its computer in the chat" },
  { name: "computer_share_file", description: "Share a file from its computer in the chat as a download" },
  { name: "computer_read_file", description: "Read a file from its computer" },
  { name: "computer_update", description: "Restart its computer onto a newer base image" },
  { name: "message_bot", description: "Send a message to another bot" },
  { name: "post_to_chat", description: "Post links, code, or lists into chat during a voice call" },
  { name: "memory_write", description: "Create or update saved memory entries" },
  { name: "memory_delete", description: "Delete saved memory entries" },
];

export interface ModelDraft {
  provider: string;
  model: string;
}
export interface FallbackDraft extends ModelDraft {
  /** Stable React key; not sent to the server. */
  key: string;
}
export type Tri = "" | "yes" | "no";
export interface OpenRouterDraft {
  sort: "" | NonNullable<OpenRouterRouting["sort"]>;
  order: string[];
  only: string[];
  ignore: string[];
  allowFallbacks: Tri;
  dataCollection: "" | NonNullable<OpenRouterRouting["dataCollection"]>;
}
/** How an admin chose this bot's models: through a policy, or a pinned model with fallbacks. */
export type ModelMode = "policy" | "pinned";

export interface BotDraft {
  name: string;
  role: string;
  color: string;
  glyph: BotGlyph;
  modelMode: ModelMode;
  /** "" means the workspace default policy. */
  modelPolicyId: string;
  /** "" means the turn's complexity decides. */
  pinnedTier: "" | ComplexityTier;
  primary: ModelDraft;
  /**
   * Pinned mode: the pinned models are tried before the policy's. Bots pinned before this existed have it
   * off (the policy's models come first, the pins are its last resort) until an admin turns it on.
   */
  overridePolicy: boolean;
  fallbacks: FallbackDraft[];
  cheapEnabled: boolean;
  cheap: ModelDraft;
  maxDailyUsd: string;
  openrouter: OpenRouterDraft;
  computer: {
    enabled: boolean;
    autoStart: boolean;
    /** Minutes; empty means "use the workspace default". */
    idleMinutes: string;
    memoryMiB: number;
    diskMiB: number;
    distro: "alpine" | "debian" | "none";
    network: boolean;
  };
  voice: {
    /** Preferred live voice preset (empty = workspace/provider default). */
    name: string;
    /** Optional speaking-style guidance for live voice calls. */
    instructions: string;
  };
  canMessageAll: boolean;
  canMessage: string[];
  /** Other people's bots this bot's creator agrees to it talking with (both sides must agree). */
  connectedBots: string[];
  requireApprovalFor: string[];
  backgroundApprovalProfile: ApprovalProfile;
  approvalRules: ApprovalRule[];
}

let keySeq = 0;
export const newKey = () => `f${++keySeq}`;

const emptyOpenRouter = (): OpenRouterDraft => ({ sort: "", order: [], only: [], ignore: [], allowFallbacks: "", dataCollection: "" });

function trimNumber(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/** Whether the model fields take part: true for admins, false for members (who get `MemberBot`). */
export interface FormScope {
  models: boolean;
}
const ADMIN: FormScope = { models: true };

export function toDraft(bot: Bot | MemberBot): BotDraft {
  // Members' bots carry no model fields; their draft keeps empty placeholders that are never sent.
  const full = bot as Partial<Pick<Bot, "routing" | "modelPolicyId" | "pinnedTier">>;
  const r = full.routing;
  const or = r?.openrouter;
  return {
    name: bot.name,
    role: bot.role,
    color: bot.color,
    glyph: bot.glyph,
    // A bot with its own policy, or with no pinned model at all, is routed by a policy.
    modelMode: full.modelPolicyId || !r ? "policy" : "pinned",
    modelPolicyId: full.modelPolicyId ?? "",
    pinnedTier: full.pinnedTier ?? "",
    primary: r ? { ...r.primary } : { provider: "", model: "" },
    overridePolicy: !r || r.overridePolicy === true,
    fallbacks: (r?.fallbacks ?? []).map((f) => ({ ...f, key: newKey() })),
    cheapEnabled: !!r?.cheap,
    cheap: r?.cheap ? { ...r.cheap } : { provider: r?.primary.provider ?? "", model: "" },
    maxDailyUsd: r?.maxDailyUsd === undefined ? "" : String(r.maxDailyUsd),
    openrouter: or
      ? {
          sort: or.sort ?? "",
          order: or.order ?? [],
          only: or.only ?? [],
          ignore: or.ignore ?? [],
          allowFallbacks: or.allowFallbacks === undefined ? "" : or.allowFallbacks ? "yes" : "no",
          dataCollection: or.dataCollection ?? "",
        }
      : emptyOpenRouter(),
    computer: {
      enabled: bot.computer.enabled,
      autoStart: bot.computer.autoStart,
      idleMinutes: bot.computer.idleShutdownSeconds === undefined ? "" : trimNumber(bot.computer.idleShutdownSeconds / 60),
      memoryMiB: bot.computer.memoryMiB,
      // Bots saved before disks had a size have none; the server gives them the default.
      diskMiB: bot.computer.diskMiB ?? DEFAULT_COMPUTER_DISK_MIB,
      distro: bot.computer.distro,
      network: bot.computer.network,
    },
    voice: {
      name: bot.voice?.name ?? "",
      instructions: bot.voice?.instructions ?? "",
    },
    canMessageAll: bot.canMessage === "all",
    canMessage: bot.canMessage === "all" ? [] : [...bot.canMessage],
    connectedBots: [...(bot.connectedBots ?? [])],
    requireApprovalFor: [...bot.requireApprovalFor],
    backgroundApprovalProfile: bot.backgroundApprovalProfile ?? "bot_default",
    approvalRules: [...(bot.approvalRules ?? [])],
  };
}

/** The provider a new bot starts on: OpenRouter if configured, else whatever comes first. */
export function defaultProvider(providers: PublicProvider[]): PublicProvider | undefined {
  return providers.find((p) => p.kind === "openrouter") ?? providers.find((p) => p.kind === "openai-compatible") ?? providers[0];
}

/** A model slug to prefill when a provider is picked; only the demo provider has an obvious one. */
export function defaultModel(provider: PublicProvider | undefined): string {
  return provider?.kind === "mock" ? "demo" : "";
}

export function newDraft(providers: PublicProvider[], existing: (Bot | MemberBot)[]): BotDraft {
  const provider = defaultProvider(providers);
  const usedColors = new Set(existing.map((b) => b.color.toUpperCase()));
  const usedGlyphs = new Set(existing.map((b) => b.glyph));
  const primary = { provider: provider?.id ?? "", model: defaultModel(provider) };
  return {
    name: "",
    role: "",
    color: BOT_COLORS.find((c) => !usedColors.has(c)) ?? BOT_COLORS[existing.length % BOT_COLORS.length]!,
    glyph: BOT_GLYPHS.find((g) => !usedGlyphs.has(g)) ?? BOT_GLYPHS[existing.length % BOT_GLYPHS.length]!,
    modelMode: "policy",
    modelPolicyId: "",
    pinnedTier: "",
    primary,
    overridePolicy: true,
    fallbacks: [],
    cheapEnabled: false,
    cheap: { ...primary, model: "" },
    maxDailyUsd: "",
    openrouter: emptyOpenRouter(),
    computer: { enabled: true, autoStart: false, idleMinutes: "", memoryMiB: 1024, diskMiB: DEFAULT_COMPUTER_DISK_MIB, distro: "alpine", network: true },
    voice: { name: "", instructions: "" },
    canMessageAll: true,
    canMessage: [],
    connectedBots: [],
    requireApprovalFor: [],
    backgroundApprovalProfile: "bot_default",
    approvalRules: [],
  };
}

/** What the quick New chat dialog hands to the full form when someone picks "More options". */
export type QuickDraft = Pick<BotDraft, "name" | "color" | "glyph">;

/** The history-state key the quick draft travels under, so it never appears in the address or the server's logs. */
const QUICK_DRAFT_KEY = "newBotDraft";

export function quickDraftState(draft: BotDraft): HistoryState {
  const state: HistoryState & { [QUICK_DRAFT_KEY]: QuickDraft } = { [QUICK_DRAFT_KEY]: { name: draft.name, color: draft.color, glyph: draft.glyph } };
  return state;
}

/**
 * Reads a quick draft back out of history state. History state outlives the page
 * (reloads, restored sessions, older app versions), so anything unexpected is dropped
 * field by field rather than trusted.
 */
export function readQuickDraft(state: unknown): Partial<QuickDraft> | undefined {
  if (!state || typeof state !== "object") return undefined;
  const raw = (state as Record<string, unknown>)[QUICK_DRAFT_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const { name, color, glyph } = raw as Record<string, unknown>;
  const out: Partial<QuickDraft> = {};
  if (typeof name === "string") out.name = name.slice(0, 40);
  const knownColor = typeof color === "string" ? BOT_COLORS.find((c) => c === color.toUpperCase()) : undefined;
  if (knownColor) out.color = knownColor;
  if (typeof glyph === "string" && (BOT_GLYPHS as string[]).includes(glyph)) out.glyph = glyph as BotGlyph;
  return Object.keys(out).length ? out : undefined;
}

/** True when any model in the draft routes through an OpenRouter provider. */
export function usesOpenRouter(draft: BotDraft, providers: PublicProvider[]): boolean {
  const openrouter = new Set(providers.filter((p) => p.kind === "openrouter").map((p) => p.id));
  const refs = [draft.primary, ...draft.fallbacks, ...(draft.cheapEnabled ? [draft.cheap] : [])];
  return refs.some((r) => openrouter.has(r.provider));
}

function toOpenRouter(d: OpenRouterDraft): OpenRouterRouting | undefined {
  const out: OpenRouterRouting = {};
  if (d.sort) out.sort = d.sort;
  if (d.order.length) out.order = d.order;
  if (d.only.length) out.only = d.only;
  if (d.ignore.length) out.ignore = d.ignore;
  if (d.allowFallbacks) out.allowFallbacks = d.allowFallbacks === "yes";
  if (d.dataCollection) out.dataCollection = d.dataCollection;
  return Object.keys(out).length ? out : undefined;
}

const ref = (m: ModelDraft): ModelRef => ({ provider: m.provider, model: m.model.trim() });

function modelFields(draft: BotDraft, providers: PublicProvider[]): Pick<BotInput, "routing" | "modelPolicyId" | "pinnedTier"> {
  const usd = draft.maxDailyUsd.trim();
  const openrouter = usesOpenRouter(draft, providers) ? toOpenRouter(draft.openrouter) : undefined;
  return {
    ...(draft.modelMode === "policy" && draft.modelPolicyId && { modelPolicyId: draft.modelPolicyId }),
    ...(draft.modelMode === "pinned" && {
      routing: {
        primary: ref(draft.primary),
        fallbacks: draft.fallbacks.map(ref),
        ...(draft.overridePolicy && { overridePolicy: true }),
        ...(draft.cheapEnabled && { cheap: ref(draft.cheap) }),
        ...(usd !== "" && { maxDailyUsd: Number(usd) }),
        ...(openrouter && { openrouter }),
      },
    }),
    ...(draft.pinnedTier && { pinnedTier: draft.pinnedTier }),
  };
}

/** The full request body for this draft. Call `validate` first. Members' bodies carry no model fields. */
export function toInput(draft: BotDraft, providers: PublicProvider[], scope: FormScope = ADMIN): BotInput {
  const idle = draft.computer.idleMinutes.trim();
  const voiceName = draft.voice.name.trim();
  const voiceInstructions = draft.voice.instructions.trim();
  const voice =
    voiceName || voiceInstructions
      ? {
          ...(voiceName && { name: voiceName }),
          ...(voiceInstructions && { instructions: voiceInstructions }),
        }
      : undefined;
  return {
    name: draft.name.trim(),
    role: draft.role.trim(),
    color: draft.color.toUpperCase(),
    glyph: draft.glyph,
    ...(scope.models && modelFields(draft, providers)),
    computer: {
      enabled: draft.computer.enabled,
      autoStart: draft.computer.autoStart,
      ...(idle !== "" && { idleShutdownSeconds: Math.round(Number(idle) * 60) }),
      memoryMiB: draft.computer.memoryMiB,
      diskMiB: draft.computer.diskMiB,
      distro: draft.computer.distro,
      network: draft.computer.network,
    },
    ...(voice && { voice }),
    canMessage: draft.canMessageAll ? "all" : [...draft.canMessage],
    connectedBots: [...draft.connectedBots],
    requireApprovalFor: [...draft.requireApprovalFor],
    backgroundApprovalProfile: draft.backgroundApprovalProfile,
    approvalRules: draft.approvalRules
      .map((r) => ({ ...r, tool: r.tool.trim() }))
      .filter((r) => r.tool.length > 0),
  };
}

/** Model fields an admin can clear. A PATCH clears one by sending `null`. */
const CLEARABLE = ["routing", "modelPolicyId", "pinnedTier"] as const;

/**
 * A PATCH body: `BotPatch`, plus `null` for a model or voice field that is being
 * cleared (switching to the default policy, unpinning a tier, dropping a
 * pinned model, or clearing voice preferences).
 */
export type BotPatchBody = Omit<BotPatch, (typeof CLEARABLE)[number] | "voice"> & {
  routing?: BotPatch["routing"] | null;
  modelPolicyId?: string | null;
  pinnedTier?: ComplexityTier | null;
  voice?: BotPatch["voice"] | null;
};

/** Only the top-level fields that differ from `original`, for PATCH. */
export function toPatch(original: Bot | MemberBot, draft: BotDraft, providers: PublicProvider[], scope: FormScope = ADMIN): BotPatchBody {
  const next = toInput(draft, providers, scope);
  const base = toInput(toDraft(original), providers, scope);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(next) as (keyof BotInput)[]) {
    if (JSON.stringify(next[key]) !== JSON.stringify(base[key])) patch[key] = next[key];
  }
  if (scope.models) for (const key of CLEARABLE) if (key in base && !(key in next)) patch[key] = null;
  if ("voice" in base && !("voice" in next)) patch.voice = null;
  // Connections go as changes, so saving cannot reconnect a bot someone else disconnected meanwhile.
  if (patch.connectedBots) {
    const before = new Set(base.connectedBots ?? []);
    const after = new Set(next.connectedBots ?? []);
    delete patch.connectedBots;
    const connect = [...after].filter((id) => !before.has(id));
    const disconnect = [...before].filter((id) => !after.has(id));
    if (connect.length) patch.connect = connect;
    if (disconnect.length) patch.disconnect = disconnect;
  }
  return patch as BotPatchBody;
}

export function isDirty(baseline: BotDraft, draft: BotDraft, providers: PublicProvider[], scope: FormScope = ADMIN): boolean {
  return JSON.stringify(toInput(baseline, providers, scope)) !== JSON.stringify(toInput(draft, providers, scope));
}

/** Field key -> message. Keys: name, role, color, primary, fallbacks.N, cheap, maxDailyUsd, idle, memory. */
export type FormErrors = Partial<Record<string, string>>;

export function validate(draft: BotDraft, providers: PublicProvider[], scope: FormScope = ADMIN): FormErrors {
  const errors: FormErrors = {};
  const known = new Set(providers.map((p) => p.id));
  const name = draft.name.trim();
  if (!name) errors.name = "Give the bot a name.";
  else if (name.length > 40) errors.name = "Keep the name to 40 characters or fewer.";
  if (draft.role.trim().length > 80) errors.role = "Keep the role to 80 characters or fewer.";
  if (!/^#[0-9a-fA-F]{6}$/.test(draft.color)) errors.color = "Pick a colour.";
  const checkModel = (m: ModelDraft, what: string) => {
    if (!m.provider) return `Choose a provider for the ${what}.`;
    if (!known.has(m.provider)) return `The provider for the ${what} no longer exists. Choose another.`;
    if (!m.model.trim()) return `Enter the ${what} slug.`;
    return undefined;
  };
  if (scope.models && draft.modelMode === "pinned") {
    const p = checkModel(draft.primary, "primary model");
    if (p) errors.primary = p;
    draft.fallbacks.forEach((f, i) => {
      const e = checkModel(f, `fallback ${i + 1} model`);
      if (e) errors[`fallbacks.${i}`] = e;
    });
    if (draft.fallbacks.length > MAX_FALLBACKS) errors.fallbacks = `Use at most ${MAX_FALLBACKS} fallbacks.`;
    if (draft.cheapEnabled) {
      const e = checkModel(draft.cheap, "cheap-task model");
      if (e) errors.cheap = e;
    }
    const usd = draft.maxDailyUsd.trim();
    if (usd !== "" && !(Number.isFinite(Number(usd)) && Number(usd) >= 0)) errors.maxDailyUsd = "Enter an amount in US dollars, like 25 or 2.50, or leave it empty for no limit.";
  }
  const idle = draft.computer.idleMinutes.trim();
  if (idle !== "") {
    const seconds = Math.round(Number(idle) * 60);
    if (!Number.isFinite(seconds) || seconds < 10 || seconds > 86_400) errors.idle = "Use a number of minutes between 0.2 and 1440, or leave it empty for the default.";
  }
  const mem = draft.computer.memoryMiB;
  if (!Number.isInteger(mem) || mem < 64 || mem > 4096) errors.memory = "Memory must be between 64 and 4096 MiB.";
  const disk = draft.computer.diskMiB;
  if (!Number.isInteger(disk) || disk < 64 || disk > 65_536) errors.disk = "Disk size must be between 64 MiB and 64 GiB.";
  if (draft.voice.name.trim().length > 60) errors["voice.name"] = "Keep the voice name to 60 characters or fewer.";
  if (draft.voice.instructions.length > 1000) errors["voice.instructions"] = "Keep speaking style instructions to 1,000 characters or fewer.";
  return errors;
}

const serverPaths: [RegExp, string][] = [
  [/^name\b/, "name"],
  [/^role\b/, "role"],
  [/^color\b/, "color"],
  [/^routing\.primary\b/, "primary"],
  [/^routing\.fallbacks\.(\d+)/, "fallbacks.$1"],
  [/^routing\.fallbacks\b/, "fallbacks"],
  [/^routing\.cheap\b/, "cheap"],
  [/^routing\.maxDailyUsd\b/, "maxDailyUsd"],
  [/^modelPolicyId\b/, "modelPolicyId"],
  [/^computer\.idleShutdownSeconds\b/, "idle"],
  [/^computer\.memoryMiB\b/, "memory"],
  [/^voice\.name\b/, "voice.name"],
  [/^voice\.instructions\b/, "voice.instructions"],
  [/^voice\b/, "voice.name"],
];

/**
 * Splits a failed save into a sentence for the banner and, where the server
 * names a field (`routing.primary.model: …`, or a duplicate name), the field it belongs to.
 */
export function serverError(err: unknown): { message: string; field?: string } {
  const message = errorMessage(err);
  if (err instanceof ApiError) {
    if (/^A bot named /.test(message)) return { message, field: "name" };
    if (/a disk cannot be made smaller/.test(message)) return { message, field: "disk" };
    const m = /^([\w.]+): (.+)$/.exec(message);
    if (m) {
      for (const [re, field] of serverPaths) {
        const hit = re.exec(m[1]!);
        if (hit) return { message, field: field.replace("$1", hit[1] ?? "") };
      }
    }
  }
  return { message };
}
