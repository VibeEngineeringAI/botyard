import { createHash, randomBytes } from "node:crypto";
import { STATUS_CODES } from "node:http";
import {
  ConditionFailedError,
  KEY_PATTERN,
  keys,
  newId,
  OpenRouterConnectFinish,
  OpenRouterConnectInput,
  type OpenRouterConnectStart,
  type Provider,
} from "@botyard/core";
import type { Hono } from "hono";
import { z } from "zod";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { requireAdmin } from "../../lib/auth.ts";
import { readCapped, ResponseTooLarge } from "../../lib/fetch.ts";
import { queryAll, readJson, update } from "../../lib/http.ts";
import { loadAuthSettings, webOriginAccepted } from "../../lib/security.ts";
import { changeWorkspace } from "./workspace.ts";
import type { ProviderFailure } from "./providers.ts";

export interface OpenRouterConnectHelpers {
  clearCache(id: string): void;
  configureProvider(ctx: AppContext, current: Provider, patch: { apiKey: string }): Provider;
  publicProvider(provider: Provider): { id: string; hasApiKey: boolean } & Omit<Provider, "apiKeyEnc">;
  networkFailure(error: unknown, signal: AbortSignal): ProviderFailure;
  requestTimeoutMs: number;
}

const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
const OPENROUTER_AUTH_KEYS_URL = "https://openrouter.ai/api/v1/auth/keys";
const CONNECT_TTL_MS = 10 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
const AUTH_KEYS_MAX_BYTES = 64 * 1024;
const STATE_PATTERN = /^[A-Za-z0-9_-]{20,100}$/;

interface ConnectStateDoc {
  verifierEnc: string;
  userId: string;
  mode: "redirect" | "code";
  providerId?: string;
  attempts: number;
  /** Short lease while a code-mode exchange is in flight, so two concurrent submits cannot both call OpenRouter. */
  busyUntil?: number;
}

const AuthKeyResponse = z.object({
  key: z.string().trim().min(1),
});

const connectAad = (state: string) => JSON.stringify(["openrouter.connect.verifier", state]);

const invalidState = () =>
  new HttpError(400, "invalid_state", "This OpenRouter sign-in expired or was already used. Start again.");

function requireSessionAdmin(c: Parameters<typeof requireAdmin>[0]) {
  const viewer = requireAdmin(c);
  if (viewer.via !== "session") {
    throw new HttpError(
      400,
      "invalid_request",
      "Sign in with an admin account to connect with OpenRouter, or save an API key directly.",
    );
  }
  return viewer;
}

function canRedirectOrigin(origin: string): boolean {
  const parsed = URL.parse(origin);
  if (!parsed) return false;
  return parsed.protocol === "https:" || (parsed.protocol === "http:" && parsed.hostname === "localhost");
}

function nextOpenRouterName(existing: Provider[]): string {
  const taken = new Set(existing.map(p => p.name.trim().toLowerCase()));
  if (!taken.has("openrouter")) return "OpenRouter";
  for (let n = 2; ; n++) {
    const candidate = `OpenRouter ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

async function exchangeCode(code: string, verifier: string, helpers: OpenRouterConnectHelpers): Promise<string> {
  const signal = AbortSignal.timeout(helpers.requestTimeoutMs);
  let response: Response;
  try {
    response = await fetch(OPENROUTER_AUTH_KEYS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
      signal,
      redirect: "manual",
    });
  } catch (error) {
    const failure = helpers.networkFailure(error, signal);
    throw new HttpError(502, failure.reason, failure.message);
  }

  if (!response.ok) {
    await response.body?.cancel();
    const status = response.status;
    const label = `HTTP ${status} (${STATUS_CODES[status] ?? "request failed"})`;
    if (status === 400 || status === 401 || status === 403) {
      throw new HttpError(400, "key_rejected", "OpenRouter did not accept that code. Check that it's complete, or start again.");
    }
    if (status === 429) {
      throw new HttpError(502, "rate_limited", "OpenRouter is limiting requests right now (HTTP 429). Wait a minute and try again.");
    }
    if (status >= 300 && status < 400) {
      throw new HttpError(502, "provider_error", `OpenRouter answered with a redirect, ${label}.`);
    }
    if (status >= 500) {
      throw new HttpError(502, "provider_error", `OpenRouter returned ${label}. It may be down; try again shortly.`);
    }
    throw new HttpError(502, "provider_error", `OpenRouter returned ${label}.`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await readCapped(response, AUTH_KEYS_MAX_BYTES, signal));
  } catch (error) {
    if (error instanceof ResponseTooLarge || error instanceof SyntaxError) {
      throw new HttpError(502, "bad_response", "OpenRouter returned an unexpected response.");
    }
    const failure = helpers.networkFailure(error, signal);
    throw new HttpError(502, failure.reason, failure.message);
  }
  const parsed = AuthKeyResponse.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(502, "bad_response", "OpenRouter returned an unexpected response.");
  }
  return parsed.data.key;
}

export function registerOpenRouterConnect(app: Hono, ctx: AppContext, helpers: OpenRouterConnectHelpers) {
  const authSettings = loadAuthSettings(ctx.config);

  app.post("/api/providers/openrouter/connect", async c => {
    const viewer = requireSessionAdmin(c);
    const input = await readJson(c, OpenRouterConnectInput);

    let mode: "redirect" | "code" = "code";
    if (input.origin !== undefined) {
      if (webOriginAccepted(authSettings, input.origin) !== true) {
        throw new HttpError(400, "invalid_request", "This page's address is not accepted by the server.");
      }
      mode = canRedirectOrigin(input.origin) ? "redirect" : "code";
    }

    if (input.providerId !== undefined) {
      const sk = keys.provider(input.providerId);
      const doc = KEY_PATTERN.test(sk) ? await ctx.docs.get<Provider>(keys.workspace, sk) : null;
      if (!doc) throw notFound("Provider");
      if (doc.data.kind !== "openrouter") {
        throw new HttpError(400, "invalid_request", "Only an OpenRouter provider can be connected with OpenRouter.");
      }
    }

    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const expiresAt = ctx.now() + CONNECT_TTL_MS;

    const record: ConnectStateDoc = {
      verifierEnc: ctx.secrets.encrypt(verifier, { aad: connectAad(state) }),
      userId: viewer.userId,
      mode,
      ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
      attempts: 0,
    };
    await ctx.docs.put(keys.openRouterConnect(state), "state", record, { condition: "absent", expiresAt });

    const url = new URL(OPENROUTER_AUTH_URL);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("key_label", "Botyard");
    if (mode === "redirect") {
      url.searchParams.set("callback_url", `${input.origin}/models/providers`);
      url.searchParams.set("state", state);
    }

    return c.json({ url: url.toString(), state, mode, expiresAt } satisfies OpenRouterConnectStart);
  });

  app.post("/api/providers/openrouter/connect/finish", async c => {
    const viewer = requireSessionAdmin(c);
    const input = await readJson(c, OpenRouterConnectFinish);
    if (!STATE_PATTERN.test(input.state)) throw invalidState();

    const pk = keys.openRouterConnect(input.state);
    const doc = await ctx.docs.get<ConnectStateDoc>(pk, "state");
    if (!doc || (doc.expiresAt !== undefined && doc.expiresAt <= ctx.now()) || doc.data.userId !== viewer.userId) {
      throw invalidState();
    }

    let verifier: string;
    try {
      verifier = ctx.secrets.decrypt(doc.data.verifierEnc, { aad: connectAad(input.state) });
    } catch {
      throw invalidState();
    }

    // Redirect mode is single use (deleted before calling OpenRouter). Code mode allows up to 5
    // tries so a mistyped code can be corrected, with a short lease to stop concurrent duplicates.
    let retryDoc: { data: ConnectStateDoc; version: number; expiresAt: number | undefined } | undefined;
    if (doc.data.mode === "redirect" || doc.data.attempts + 1 >= MAX_CODE_ATTEMPTS) {
      try {
        await ctx.docs.delete(pk, "state", { condition: { version: doc.version } });
      } catch (error) {
        if (error instanceof ConditionFailedError) throw invalidState();
        throw error;
      }
    } else {
      if (doc.data.busyUntil !== undefined && doc.data.busyUntil > ctx.now()) {
        throw new HttpError(409, "conflict", "This OpenRouter sign-in is already being finished. Wait a moment and try again.");
      }
      const nextData: ConnectStateDoc = {
        ...doc.data,
        attempts: doc.data.attempts + 1,
        busyUntil: ctx.now() + helpers.requestTimeoutMs + 2_000,
      };
      try {
        const written = await ctx.docs.put(pk, "state", nextData, {
          condition: { version: doc.version },
          ...(doc.expiresAt !== undefined ? { expiresAt: doc.expiresAt } : {}),
        });
        retryDoc = { data: nextData, version: written.version, expiresAt: doc.expiresAt };
      } catch (error) {
        if (error instanceof ConditionFailedError) throw invalidState();
        throw error;
      }
    }

    let apiKey: string;
    try {
      apiKey = await exchangeCode(input.code, verifier, helpers);
    } catch (error) {
      if (retryDoc) {
        const { busyUntil: _busy, ...released } = retryDoc.data;
        await ctx.docs.put(pk, "state", released, {
          condition: { version: retryDoc.version },
          ...(retryDoc.expiresAt !== undefined ? { expiresAt: retryDoc.expiresAt } : {}),
        }).catch(err => {
          if (!(err instanceof ConditionFailedError)) throw err;
        });
      }
      throw error;
    }

    if (retryDoc) {
      await ctx.docs.delete(pk, "state", { condition: { version: retryDoc.version } }).catch(err => {
        if (!(err instanceof ConditionFailedError)) throw err;
      });
    }

    if (doc.data.providerId) {
      const providerId = doc.data.providerId;
      const updated = await update<Provider>(ctx.docs, keys.workspace, keys.provider(providerId), current => {
        if (!current) throw notFound("Provider");
        if (current.kind !== "openrouter") {
          throw new HttpError(400, "invalid_request", "Only an OpenRouter provider can be connected with OpenRouter.");
        }
        return helpers.configureProvider(ctx, current, { apiKey });
      });
      helpers.clearCache(providerId);
      ctx.events.publish({ type: "models.changed" });
      return c.json(helpers.publicProvider(updated!));
    }

    const created = await changeWorkspace(ctx, async () => {
      const existing = (await queryAll<Provider>(ctx.docs, keys.workspace, { prefix: keys.provider("") })).map(d => d.data);
      const now = ctx.now();
      const provider = helpers.configureProvider(ctx, {
        id: newId("prv", now),
        name: nextOpenRouterName(existing),
        kind: "openrouter",
        headers: {},
        createdAt: now,
        updatedAt: now,
      }, { apiKey });
      return {
        ops: [{ type: "put", sk: keys.provider(provider.id), data: provider, condition: "absent" }],
        result: provider,
      };
    });
    ctx.events.publish({ type: "models.changed" });
    return c.json(helpers.publicProvider(created));
  });
}
