/**
 * Which live audio model a bot talks with. In order:
 *   1. the bot's model policy, task `voice` (an admin's explicit choice);
 *   2. the bot's pinned primary provider, when that provider can do live audio;
 *   3. the first live-capable provider in the workspace with a key (OpenAI, then Google, then xAI),
 *      or the built-in demo when the workspace has nothing else.
 * So a workspace with only an OpenAI key gets voice with no further setup.
 */
import {
  isLiveProviderKind,
  keys,
  LIVE_PROVIDER_DEFAULTS,
  type Bot,
  type LiveProviderDefaults,
  type ModelProfile,
  type Provider,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { providersFor } from "../bots/provider-store.ts";

export type LiveKind = "openai" | "google" | "xai" | "mock";

export interface VoiceCandidate {
  provider: Provider;
  kind: LiveKind;
  model: string;
  defaults: LiveProviderDefaults;
  source: "policy" | "pinned" | "discovered";
}

const DISCOVERY_ORDER: readonly LiveKind[] = ["openai", "google", "xai"];

/** Live models are named for it; a chat model on the same vendor (gpt-5, gemini-pro) cannot hold a call. */
export function looksLive(kind: LiveKind, model: string): boolean {
  if (LIVE_PROVIDER_DEFAULTS[kind]?.models.includes(model)) return true;
  if (kind === "mock") return model === "demo";
  return /realtime|live|voice|native-audio/i.test(model);
}

/** A provider the server can open a live session on: a live kind, with a key unless it is the demo. */
function usable(provider: Provider | undefined): provider is Provider & { kind: LiveKind } {
  if (!provider || !isLiveProviderKind(provider.kind)) return false;
  return provider.kind === "mock" || Boolean(provider.apiKeyEnc);
}

function candidate(provider: Provider & { kind: LiveKind }, model: string, source: VoiceCandidate["source"]): VoiceCandidate {
  return { provider, kind: provider.kind, model, defaults: LIVE_PROVIDER_DEFAULTS[provider.kind]!, source };
}

export async function resolveVoice(ctx: AppContext, bot: Bot): Promise<VoiceCandidate | null> {
  const providers = await providersFor(ctx);

  const policy = await ctx.services.models?.policyForBot(bot.id);
  // The voice entry only: unlike other tasks, voice never falls back to the chat models.
  for (const id of policy?.tasks.voice?.standard ?? []) {
    const profile = (await ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(id)))?.data;
    if (!profile?.enabled) continue;
    const provider = providers.get(profile.provider);
    if (usable(provider) && looksLive(provider.kind, profile.model)) return candidate(provider, profile.model, "policy");
  }

  const pinned = bot.routing?.primary;
  const pinnedProvider = pinned ? providers.get(pinned.provider) : undefined;
  // A demo pin (every seeded bot has one) does not hide a real provider the workspace has since added.
  if (pinned && usable(pinnedProvider) && (pinnedProvider.kind !== "mock" || providers.demoOnly)) {
    const model = looksLive(pinnedProvider.kind, pinned.model) ? pinned.model : LIVE_PROVIDER_DEFAULTS[pinnedProvider.kind]!.defaultModel;
    return candidate(pinnedProvider, model, "pinned");
  }

  const all = providers.list();
  for (const kind of DISCOVERY_ORDER) {
    const found = all.find((p) => p.kind === kind && usable(p));
    if (found && usable(found)) return candidate(found, LIVE_PROVIDER_DEFAULTS[kind]!.defaultModel, "discovered");
  }
  if (providers.demoOnly) {
    const demo = all.find((p) => p.kind === "mock");
    if (demo && usable(demo)) return candidate(demo, "demo", "discovered");
  }
  return null;
}

const ALL_KNOWN_VOICES = new Set(
  Object.values(LIVE_PROVIDER_DEFAULTS)
    .flatMap((entry) => entry?.voices ?? [])
    .map((voice) => voice.toLowerCase()),
);
const CUSTOM_VOICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;

/**
 * The voice preset for a call: the request's, else the bot's, else the backend's default.
 * Matches built-in presets case-insensitively, passes through valid custom voice names that do
 * not belong exclusively to another vendor's built-in list, and falls back to the backend's
 * default when a foreign vendor's preset was saved on the bot.
 */
export function pickVoice(defaults: LiveProviderDefaults, ...preferred: (string | undefined)[]): string {
  for (const raw of preferred) {
    const name = raw?.trim();
    if (!name) continue;
    const match = defaults.voices.find((voice) => voice.toLowerCase() === name.toLowerCase());
    if (match) return match;
    if (defaults.protocol !== "mock" && CUSTOM_VOICE_NAME.test(name) && !ALL_KNOWN_VOICES.has(name.toLowerCase())) {
      return name;
    }
  }
  return defaults.defaultVoice;
}
