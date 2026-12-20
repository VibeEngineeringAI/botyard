/** Fixtures for the Models and Routing tests. */
import type { Bot, ModelPolicy, ModelProfile, PublicProvider, RoutingDecision } from "@botyard/core";

export const providers: PublicProvider[] = [
  { id: "prv_or", name: "OpenRouter", kind: "openrouter", headers: {}, hasApiKey: true, createdAt: 0, updatedAt: 0 },
  { id: "prv_demo", name: "Demo", kind: "mock", headers: {}, hasApiKey: false, createdAt: 0, updatedAt: 0 },
];

export function profile(id: string, label: string, over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id,
    label,
    provider: "prv_or",
    model: `vendor/${id}`,
    tier: "medium",
    contextTokens: 128_000,
    supports: { tools: true, images: false, reasoning: false },
    enabled: true,
    notes: "",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

export const haiku = profile("pf_haiku", "Haiku", { model: "anthropic/claude-haiku-5.5", tier: "small", price: { inputPerMTok: 1, outputPerMTok: 5 } });
export const sonnet = profile("pf_sonnet", "Sonnet", { model: "anthropic/claude-sonnet-5.5", tier: "medium", contextTokens: 200_000, supports: { tools: true, images: true, reasoning: true }, price: { inputPerMTok: 3, outputPerMTok: 15 } });
export const tiny = profile("pf_tiny", "Tiny", { model: "local/tiny", tier: "small", contextTokens: 32_000, supports: { tools: false, images: false, reasoning: false } });

export const complexity: ModelPolicy["complexity"] = {
  enabled: true,
  recentTurns: 6,
  recentConversations: 5,
  thresholds: { standard: 0.35, complex: 0.7 },
  judge: "uncertain",
  uncertainBand: 0.1,
  stepDownAfter: 3,
};
export const compaction: ModelPolicy["compaction"] = { enabled: true, triggerRatio: 0.7, keepRecentMessages: 12, toolOutputChars: 2000, summaryMaxTokens: 1500 };

export function policy(id: string, name: string, over: Partial<ModelPolicy> = {}): ModelPolicy {
  return { id, name, description: "", tasks: {}, complexity, compaction, isDefault: false, createdAt: 0, updatedAt: 1, ...over };
}

export const balanced = policy("pol_balanced", "Balanced", {
  isDefault: true,
  tasks: { chat: { simple: ["pf_haiku"], standard: ["pf_sonnet", "pf_haiku"], complex: ["pf_sonnet"] } },
});

export const atlas: Bot = {
  id: "bot_atlas",
  name: "Atlas",
  role: "Research",
  instructions: "",
  color: "#3867C8",
  glyph: "circle",
  modelPolicyId: "pol_balanced",
  computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all",
  requireApprovalFor: [],
  createdAt: 0,
  updatedAt: 0,
};

export function decision(id: string, over: Partial<RoutingDecision> = {}): RoutingDecision {
  return {
    id,
    at: Date.UTC(2026, 10, 25, 12, 0),
    task: "chat",
    botId: "bot_atlas",
    conversationId: "conv_1",
    policyId: "pol_balanced",
    assessment: {
      score: 0.42,
      tier: "standard",
      rawTier: "standard",
      method: "heuristic",
      reasons: ["contains-code"],
      signals: {
        requestChars: 640,
        hasCode: true,
        hasAttachment: false,
        multiStep: false,
        recentToolCalls: 0,
        recentToolFailures: 0,
        dissatisfaction: false,
        previousIncomplete: false,
        recentConversationTiers: ["simple"],
        recentEscalationRate: 0.25,
      },
      basedOn: { messages: 4, conversations: 1 },
    },
    chosen: { profileId: "pf_sonnet", provider: "prv_or", model: "anthropic/claude-sonnet-5.5" },
    attempts: [{ profileId: "pf_sonnet", provider: "prv_or", model: "anthropic/claude-sonnet-5.5", ok: true, ms: 2100 }],
    inputTokens: 1200,
    outputTokens: 300,
    costUsd: 0.0081,
    contextTokens: 1200,
    ...over,
  };
}

/**
 * A stand-in for the policy endpoints with the server's real concurrency rule:
 * PATCH with `?ifUpdatedAt=` is refused with 412 once someone else has saved.
 * `hold(method)` delays the next response of that method until released: the
 * server has already acted (a PATCH is stored, a GET has read), only the answer
 * is slow, so a test can act while it is in flight. Every editor rendered in the test
 * talks to this one server, like two admins in two browsers.
 */
export function policyServer(initial: ModelPolicy, profiles: ModelProfile[], extra: Record<string, (body: unknown) => Response | unknown> = {}) {
  let current = initial;
  let clock = initial.updatedAt;
  const requests: { method: string; path: string; query: Record<string, string>; body: unknown }[] = [];
  const holds = new Map<string, { released: Promise<void>; release: () => void }>();
  const failing = new Set<string>();
  const base = `/api/models/policies/${initial.id}`;
  const json = (data: unknown, status = 200) => Response.json(data, { status });

  const f = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const hold = holds.get(method);
    holds.delete(method);
    const response = respond(url, method, body);
    if (hold) await hold.released;
    return response;
  };

  const respond = (url: URL, method: string, body: unknown): Response => {
    if (method === "GET" && failing.has(url.pathname)) return json({ error: { code: "unavailable", message: "The server is busy." } }, 503);
    if (url.pathname === "/api/models/profiles") return json({ items: profiles });
    if (url.pathname === base && method === "GET") return json(current);
    if (url.pathname === base && method === "PATCH") {
      const expected = url.searchParams.get("ifUpdatedAt");
      if (expected !== null && Number(expected) !== current.updatedAt) {
        return json({ error: { code: "precondition_failed", message: "Someone else changed this policy since you opened it." } }, 412);
      }
      current = { ...current, ...(body as object), updatedAt: ++clock };
      return json(current);
    }
    const route = extra[`${method} ${url.pathname}`];
    if (route) {
      const out = route(body);
      return out instanceof Response ? out : json(out);
    }
    return json({ error: { code: "not_found", message: `No mock for ${method} ${url.pathname}` } }, 404);
  };

  return {
    fetch: f as typeof fetch,
    requests,
    writes: () => requests.filter((r) => r.method !== "GET"),
    get current() {
      return current;
    },
    /** Another admin's save, straight to the store. */
    saveElsewhere(change: Partial<ModelPolicy>) {
      current = { ...current, ...change, updatedAt: ++clock };
      return current;
    },
    hold(method: string) {
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      holds.set(method, { released, release });
      return release;
    },
    /** Makes reads of `path` fail with 503 until called again with `false`. */
    failReads(path: string, fail = true) {
      if (fail) failing.add(path);
      else failing.delete(path);
    },
  };
}
