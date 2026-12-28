/** Form model for adding and editing a model provider. */
import type { OpenRouterRouting, ProviderInput, ProviderKind, ProviderPatch, PublicProvider } from "@botyard/core";
import { providerPresetFor } from "@botyard/core/rules";

export const OPENROUTER_URL = "https://openrouter.ai/api/v1";
/** Kinds with an address of their own; for these the base URL is optional. */
export const DEFAULT_URL: Partial<Record<ProviderKind, string>> = {
  openrouter: OPENROUTER_URL,
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com",
  xai: "https://api.x.ai/v1",
};

export const kindLabel: Record<ProviderKind, string> = {
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google Gemini",
  xai: "xAI Grok",
  "openai-compatible": "OpenAI-compatible",
  mock: "Built-in demo",
};

export interface HeaderRow {
  key: string;
  name: string;
  value: string;
}

export interface ProviderDraft {
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  headers: HeaderRow[];
  /** What happens to the stored key on save. New providers, and saved ones with no key, use "replace". */
  keyAction: "keep" | "replace" | "remove";
  apiKey: string;
  /** OpenRouter workspace-wide privacy checkboxes. */
  zdr: boolean;
  denyDataCollection: boolean;
  /** Other OpenRouter routing fields not edited here, preserved on save. */
  otherOpenRouter?: Omit<OpenRouterRouting, "zdr" | "dataCollection">;
}

let seq = 0;
export const headerKey = () => `h${++seq}`;

export function emptyProviderDraft(): ProviderDraft {
  return { name: "", kind: "openrouter", baseUrl: "", headers: [], keyAction: "replace", apiKey: "", zdr: false, denyDataCollection: false };
}

export function providerToDraft(p: PublicProvider): ProviderDraft {
  const { zdr, dataCollection, ...other } = p.openrouter ?? {};
  const hasOther = Object.values(other).some((v) => v !== undefined);
  return {
    name: p.name,
    kind: p.kind,
    // The server fills in the kind's own address; show it as empty so "default" stays the default.
    baseUrl: p.baseUrl === DEFAULT_URL[p.kind] ? "" : (p.baseUrl ?? ""),
    headers: Object.entries(p.headers).map(([name, value]) => ({ key: headerKey(), name, value })),
    // With no key saved the key field is shown straight away, and what is typed there must be sent.
    keyAction: p.hasApiKey ? "keep" : "replace",
    apiKey: "",
    zdr: Boolean(zdr),
    denyDataCollection: dataCollection === "deny",
    ...(hasOther ? { otherOpenRouter: other } : {}),
  };
}

function headersObject(rows: HeaderRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.name.trim()) out[r.name.trim()] = r.value;
  return out;
}

function baseUrlFor(d: ProviderDraft): string | undefined {
  const url = d.baseUrl.trim();
  if (url) return url;
  return DEFAULT_URL[d.kind];
}

function buildOpenRouter(d: ProviderDraft): OpenRouterRouting | undefined {
  if (d.kind !== "openrouter") return undefined;
  const out: OpenRouterRouting = { ...(d.otherOpenRouter ?? {}) };
  if (d.zdr) out.zdr = true;
  if (d.denyDataCollection) out.dataCollection = "deny";
  return Object.keys(out).length > 0 ? out : undefined;
}

export function toProviderInput(d: ProviderDraft): ProviderInput {
  const baseUrl = baseUrlFor(d);
  const apiKey = d.apiKey.trim();
  const openrouter = buildOpenRouter(d);
  return {
    name: d.name.trim(),
    kind: d.kind,
    ...(baseUrl && { baseUrl }),
    headers: headersObject(d.headers),
    ...(apiKey && { apiKey }),
    ...(openrouter && { openrouter }),
  };
}

/** Changes for PATCH. The demo provider only takes a new name. */
export function toProviderPatch(p: PublicProvider, d: ProviderDraft): ProviderPatch {
  if (p.kind === "mock") return { name: d.name.trim() };
  const patch: ProviderPatch = { name: d.name.trim(), kind: d.kind, headers: headersObject(d.headers) };
  const baseUrl = baseUrlFor(d);
  if (baseUrl) patch.baseUrl = baseUrl;
  if (d.keyAction === "remove") patch.apiKey = null;
  else if (d.keyAction === "replace" && d.apiKey.trim()) patch.apiKey = d.apiKey.trim();
  const openrouter = buildOpenRouter(d);
  if (openrouter) patch.openrouter = openrouter;
  else if (p.openrouter !== undefined) patch.openrouter = null;
  return patch;
}

export type ProviderErrors = Partial<Record<"name" | "baseUrl" | "apiKey" | "headers", string>>;

/** Vendors whose API refuses every call without a key. OpenAI-compatible servers often need none. */
export function needsApiKey(kind: ProviderKind): boolean {
  return kind !== "openai-compatible" && kind !== "mock";
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** `saved` is the provider being edited, if any: a key it already has does not need entering again. */
export function validateProvider(d: ProviderDraft, saved?: PublicProvider): ProviderErrors {
  const errors: ProviderErrors = {};
  const name = d.name.trim();
  if (!name) errors.name = "Give the provider a name.";
  else if (name.length > 80) errors.name = "Keep the name to 80 characters or fewer.";
  if (d.kind === "mock") return errors;
  const url = d.baseUrl.trim();
  if (!url && d.kind === "openai-compatible") errors.baseUrl = "Enter the server's base URL, e.g. http://localhost:8000/v1.";
  else if (url) {
    const parsed = URL.canParse(url) ? new URL(url) : null;
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) errors.baseUrl = "Use an http:// or https:// address.";
    else if (parsed.username || parsed.password) errors.baseUrl = "Don't put credentials in the URL; use the API key field.";
  }
  // Removing a saved key is a deliberate choice, so only a provider that never had one is held back.
  if (needsApiKey(d.kind) && d.keyAction === "replace" && !d.apiKey.trim() && !saved?.hasApiKey) {
    errors.apiKey = `Enter your ${kindLabel[d.kind]} API key. ${kindLabel[d.kind]} refuses requests without one.`;
  }
  const seen = new Set<string>();
  for (const h of d.headers) {
    const n = h.name.trim();
    if (!n && !h.value) continue;
    if (!n) errors.headers = "Every header needs a name.";
    else if (!HEADER_NAME.test(n)) errors.headers = `"${n}" isn't a valid header name.`;
    else if (n.toLowerCase() === "authorization") errors.headers = "Put credentials in the API key field. Headers are stored unencrypted.";
    else if (seen.has(n.toLowerCase())) errors.headers = `The header ${n} is listed twice.`;
    if (errors.headers) break;
    seen.add(n.toLowerCase());
  }
  return errors;
}

/**
 * The recommended Fast / Everyday / Heavy models for a provider kind, as one line
 * ("Fast: Claude Haiku 5.5 · Everyday: Claude Sonnet 5.5 · Heavy: Claude Opus 5.5"),
 * or undefined for kinds with no recommendation (OpenAI-compatible servers, the demo).
 */
export function presetSummary(kind: ProviderKind): string | undefined {
  const preset = providerPresetFor(kind);
  if (!preset) return undefined;
  if (preset.fast.model === preset.standard.model && preset.standard.model === preset.complex.model) return `${preset.standard.label} for every tier`;
  return `Fast: ${preset.fast.label} · Everyday: ${preset.standard.label} · Heavy: ${preset.complex.label}`;
}
