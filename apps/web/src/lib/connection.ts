import { readLocal, writeLocal } from "./storage.ts";

/**
 * Where the API lives and how to authenticate. Desktop and mobile shells load
 * the client from file:// or capacitor://, so the base URL can be set at build
 * time (VITE_API_URL) and overridden per device (Settings).
 */
const BASE_KEY = "botyard.apiBaseUrl";
const TOKEN_KEY = "botyard.apiToken";

export function getApiBaseUrl(): string {
  const override = readLocal(BASE_KEY);
  const fromEnv = import.meta.env.VITE_API_URL as string | undefined;
  return (override || fromEnv || "").replace(/\/+$/, "");
}

export function setApiBaseUrl(url: string | null): void {
  writeLocal(BASE_KEY, url ? url.trim() : null);
}

export function getApiToken(): string | null {
  return readLocal(TOKEN_KEY);
}

export function setApiToken(token: string | null): void {
  writeLocal(TOKEN_KEY, token ? token.trim() : null);
}

/** Absolute or same-origin URL for an API path such as `/api/bots`. */
export function apiUrl(path: string): string {
  return `${getApiBaseUrl()}${path}`;
}

export function authHeaders(): Record<string, string> {
  const token = getApiToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
