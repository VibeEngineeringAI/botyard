/** Shared fixtures for the auth tests. Not imported by the server. */
import { MemoryDocumentStore, type DocumentStore } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import type { ServerModule } from "../../context.ts";
import botsModule from "../bots/index.ts";
import { createSettingsModule } from "../settings/index.ts";
import { createAuthModule, type AuthOptions } from "./index.ts";

export const PUBLIC_URL = "http://botyard.test";
export const ADMIN = { email: "admin@example.org", password: "correct horse battery" };

export interface Clock {
  time: number;
}

export interface Response2 {
  status: number;
  headers: Headers;
  json: any;
  text: string;
}

export interface Client {
  /** Cookies this client holds, by name. */
  cookies: Map<string, string>;
  bearer?: string;
  request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response2>;
}

export interface AuthHarness extends BotyardApp {
  clock: Clock;
  docs: DocumentStore;
  setupCodes: string[];
  client(options?: { bearer?: string; origin?: string | null }): Client;
  /** Signs in with a password and returns a cookie client. */
  login(email: string, password: string): Promise<Client>;
  /** Signs in and returns a bearer client (as the desktop and mobile apps do). */
  bearer(email: string, password: string): Promise<Client>;
  createUser(admin: Client, input: { email: string; name?: string; role?: "admin" | "member"; password?: string }): Promise<any>;
}

export async function startAuth(
  options: { env?: Record<string, string>; auth?: AuthOptions; modules?: ServerModule[]; docs?: DocumentStore; clock?: Clock; apiToken?: string } = {},
): Promise<AuthHarness> {
  const clock = options.clock ?? { time: 1_760_000_000_000 };
  const docs = options.docs ?? new MemoryDocumentStore({ now: () => clock.time });
  const setupCodes: string[] = [];
  const env = { BOTYARD_SEED: "off", BOTYARD_ADMIN_EMAIL: ADMIN.email, BOTYARD_ADMIN_PASSWORD: ADMIN.password, ...options.env };
  for (const [key, value] of Object.entries(env)) if (value === "") delete env[key as keyof typeof env];
  const modules = options.modules ?? [
    createSettingsModule({ sessionCheckMs: 20, pingMs: 1000 }),
    createAuthModule({ passwordCost: 2 ** 10, onSetupCode: (code) => setupCodes.push(code), ...options.auth }),
    botsModule,
  ];
  const app = await createTestApp({
    docs,
    now: () => clock.time,
    modules,
    testDefaultViewer: null,
    config: { env, publicUrl: PUBLIC_URL, ...(options.apiToken ? { apiToken: options.apiToken } : {}) },
  });

  function client(clientOptions: { bearer?: string; origin?: string | null } = {}): Client {
    const cookies = new Map<string, string>();
    const self: Client = {
      cookies,
      ...(clientOptions.bearer ? { bearer: clientOptions.bearer } : {}),
      async request(method, path, body, headers = {}) {
        const all: Record<string, string> = { ...headers };
        if (body !== undefined) all["content-type"] ??= "application/json";
        if (self.bearer) all.authorization ??= `Bearer ${self.bearer}`;
        if (cookies.size) all.cookie ??= [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
        const origin = clientOptions.origin === undefined ? PUBLIC_URL : clientOptions.origin;
        if (origin && !["GET", "HEAD"].includes(method) && !("origin" in all)) all.origin = origin;
        const res = await app.app.request(path, { method, headers: all, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
        for (const line of res.headers.getSetCookie()) {
          const [pair] = line.split(";");
          const index = pair!.indexOf("=");
          const name = pair!.slice(0, index);
          const value = pair!.slice(index + 1);
          if (!value || /Max-Age=0/.test(line)) cookies.delete(name);
          else cookies.set(name, value);
        }
        const text = await res.text();
        let json: unknown;
        try {
          json = text ? JSON.parse(text) : undefined;
        } catch {
          json = undefined;
        }
        return { status: res.status, headers: res.headers, json, text };
      },
    };
    return self;
  }

  const harness: AuthHarness = {
    ...app,
    clock,
    docs,
    setupCodes,
    client,
    async login(email, password) {
      const browser = client();
      const res = await browser.request("POST", "/api/auth/login", { email, password });
      if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.text}`);
      return browser;
    },
    async bearer(email, password) {
      const res = await client({ origin: null }).request("POST", "/api/auth/login", { email, password });
      if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.text}`);
      return client({ bearer: res.json.token, origin: null });
    },
    async createUser(admin, input) {
      const res = await admin.request("POST", "/api/users", { name: input.name ?? input.email.split("@")[0], role: "member", ...input });
      if (res.status !== 201) throw new Error(`create user failed: ${res.status} ${res.text}`);
      return res.json;
    },
  };
  return harness;
}
