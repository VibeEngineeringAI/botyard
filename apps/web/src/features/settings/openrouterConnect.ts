/**
 * Helpers for OpenRouter's sign-in connect flow, quick setup after adding a
 * provider, and formatting provider key status / UTC dates.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { ProviderKeyStatus, PublicProvider } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { credentialMode } from "../../lib/connection.ts";
import { nativeShell } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import type { useToast } from "../../ui/index.ts";

const INTENT_PREFIX = "botyard.openrouter.connect.";

/** Kept in sessionStorage across a redirect, keyed by `state`. Never holds a code or key. */
export interface OpenRouterConnectIntent {
  mode: "new" | "reconnect";
  setUpModels: boolean;
  providerId?: string;
}

/**
 * The origin to send when starting OpenRouter connect.
 * Same-origin browser tabs get redirect mode; native shells and cross-origin
 * bearer sessions omit `origin` so the server uses copy-a-code mode.
 */
export function openRouterConnectOrigin(): string | undefined {
  if (nativeShell() !== null) return undefined;
  if (credentialMode() !== "cookie") return undefined;
  return globalThis.location?.origin || undefined;
}

export function rememberConnectIntent(state: string, intent: OpenRouterConnectIntent): void {
  try {
    sessionStorage.setItem(
      `${INTENT_PREFIX}${state}`,
      JSON.stringify({
        mode: intent.mode,
        setUpModels: intent.setUpModels,
        ...(intent.providerId ? { providerId: intent.providerId } : {}),
      }),
    );
  } catch {
    // Storage unavailable: the return page falls back to skipping quick setup.
  }
}

export function takeConnectIntent(state: string): OpenRouterConnectIntent | undefined {
  try {
    const key = `${INTENT_PREFIX}${state}`;
    const raw = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<OpenRouterConnectIntent>;
    if ((parsed.mode !== "new" && parsed.mode !== "reconnect") || typeof parsed.setUpModels !== "boolean") return undefined;
    return {
      mode: parsed.mode,
      setUpModels: parsed.setUpModels,
      ...(typeof parsed.providerId === "string" && parsed.providerId ? { providerId: parsed.providerId } : {}),
    };
  } catch {
    return undefined;
  }
}

export interface PendingFinish {
  intent?: OpenRouterConnectIntent;
  promise: Promise<PublicProvider>;
}

/**
 * Deduplicates `finishOpenRouter` per `state` so React StrictMode's double
 * effect sends the one-time code exactly once. Keyed only by `state` so the
 * code itself is never stored here.
 */
const pendingFinishes = new Map<string, PendingFinish>();

export function startOpenRouterFinish(state: string, code: string): PendingFinish {
  const existing = pendingFinishes.get(state);
  if (existing) return existing;
  const intent = takeConnectIntent(state);
  const promise = api.providers.finishOpenRouter({ state, code });
  const entry: PendingFinish = { intent, promise };
  pendingFinishes.set(state, entry);
  // Prevent unhandled rejection if the page unmounts before consuming the result, and schedule fallback cleanup.
  const cleanup = () => {
    setTimeout(() => {
      if (pendingFinishes.get(state) === entry) pendingFinishes.delete(state);
    }, 60_000);
  };
  promise.then(cleanup, cleanup);
  return entry;
}

export function getPendingFinish(state: string): PendingFinish | undefined {
  return pendingFinishes.get(state);
}

export function clearPendingFinish(state: string): void {
  pendingFinishes.delete(state);
}

/** Runs after a new provider exists, without holding the dialog open: the provider stays added if this fails. */
export function runQuickSetup(client: QueryClient, toast: ReturnType<typeof useToast>, saved: PublicProvider): Promise<void> {
  return api.models.quickSetup({ providerId: saved.id }).then(
    () => {
      void client.invalidateQueries({ queryKey: qk.models.all });
      toast.success(`Recommended models for ${saved.name} are set up.`);
    },
    (err: unknown) => {
      toast.error(`${saved.name} was added, but its recommended models weren't set up. ${errorMessage(err)} Try Quick setup models on the Providers page.`);
    },
  );
}

/** Formats an epoch timestamp as "31 Dec 2027" in UTC. */
export function formatUtcDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
}

function formatKeyUsd(n: number): string {
  if (Number.isInteger(n)) return `$${n}`;
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

const RESET_PERIOD: Record<string, string> = {
  daily: " today",
  weekly: " this week",
  monthly: " this month",
};

/**
 * Formats an OpenRouter key's usage, limit and expiry, e.g.
 * "$25.50 of $100 used this month · expires 31 Dec 2027" or
 * "$25.50 used · no limit on this key".
 */
export function formatKeyStatus(key: ProviderKeyStatus | undefined): string | undefined {
  if (!key) return undefined;
  const reset = key.limitReset?.trim().toLowerCase();
  const period = reset ? (RESET_PERIOD[reset] ?? (reset === "never" || reset === "none" ? "" : ` (${key.limitReset})`)) : "";
  const parts: string[] = [];
  if (key.usedUsd !== undefined && key.limitUsd !== undefined) {
    parts.push(`${formatKeyUsd(key.usedUsd)} of ${formatKeyUsd(key.limitUsd)} used${period}`);
  } else if (key.usedUsd !== undefined) {
    parts.push(`${formatKeyUsd(key.usedUsd)} used`);
    parts.push("no limit on this key");
  } else if (key.limitUsd !== undefined) {
    if (key.remainingUsd !== undefined) parts.push(`${formatKeyUsd(key.remainingUsd)} of ${formatKeyUsd(key.limitUsd)} left${period}`);
    else parts.push(`${formatKeyUsd(key.limitUsd)} limit${period}`);
  } else if (key.remainingUsd !== undefined) {
    parts.push(`${formatKeyUsd(key.remainingUsd)} left${period}`);
  }
  if (key.expiresAt !== undefined) parts.push(`expires ${formatUtcDate(key.expiresAt)}`);
  return parts.length ? parts.join(" · ") : undefined;
}
