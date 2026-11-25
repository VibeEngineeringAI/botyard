/**
 * Typed client for every route in packages/core/src/api.ts.
 *
 *   import { api } from "@/lib/api.ts";
 *   const { items } = await api.bots.list();
 *
 * Every function returns the parsed JSON body or throws `ApiError`.
 * Only types are imported from @botyard/core, so no server code is bundled.
 */
import type {
  ApprovalInput,
  Bot,
  BotInput,
  BotPatch,
  Computer,
  ComputerEvent,
  Conversation,
  ConversationInput,
  ConversationKind,
  ConversationPatch,
  CoordinatorPolicy,
  ExecResult,
  Health,
  InstallInput,
  MarketplaceItemDetail,
  MarketplaceItemSummary,
  MarketplaceItemType,
  Message,
  ProviderInput,
  ProviderPatch,
  PublicInstall,
  PublicProvider,
  PublicWebhookEndpoint,
  RegistryReport,
  Routine,
  RoutineInput,
  RoutinePatch,
  RoutineRun,
  SettingsView,
  StorageTestResult,
  WebhookAck,
  WebhookDelivery,
  WebhookInput,
  WebhookPatch,
} from "@botyard/core";
import { apiUrl, authHeaders } from "./connection.ts";

export interface List<T> {
  items: T[];
  cursor?: string;
}
export interface Ok {
  ok: true;
}
export interface BotCapabilities {
  skills: { itemId: string; name: string; description: string }[];
  mcpServers: { itemId: string; name: string; transport: string }[];
}
export interface ProviderModel {
  id: string;
  name?: string;
  contextLength?: number;
}
export interface CronDescription {
  valid: boolean;
  description: string;
  next: number[];
}

/** A failed request. `status` is 0 when the server could not be reached. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
  get isNotFound(): boolean {
    return this.status === 404;
  }
  get isUnauthorized(): boolean {
    return this.status === 401;
  }
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

type Query = Record<string, string | number | boolean | undefined>;

export interface RequestOptions {
  query?: Query;
  /** Send the workspace token (default). Off for public routes such as `/hooks/...`. */
  auth?: boolean;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** Swappable for tests and the dev fixtures. */
let fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args);
export function setFetch(f: typeof fetch): void {
  fetchImpl = f;
}
export function getFetch(): typeof fetch {
  return fetchImpl;
}

function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
  const s = params.toString();
  return s ? `${path}?${s}` : path;
}

const enc = encodeURIComponent;

export async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(opts.auth === false ? {} : authHeaders()),
    ...opts.headers,
  };
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] ??= "application/json";
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetchImpl(apiUrl(withQuery(path, opts.query)), { method, headers, body, signal: opts.signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError(0, "network", "Could not reach the Botyard server. Check that it is running and the API address is right.");
  }
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (res.ok) throw new ApiError(res.status, "bad_response", "The server sent a response the app could not read.");
    }
  }
  if (!res.ok) throw toApiError(res.status, data);
  return data as T;
}

function toApiError(status: number, data: unknown): ApiError {
  const e = (data as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  if (e && typeof e.message === "string") {
    return new ApiError(status, typeof e.code === "string" ? e.code : "error", e.message);
  }
  if (status === 404) return new ApiError(status, "not_found", "This isn't available on the server yet.");
  if (status === 401) return new ApiError(status, "unauthorized", "The server needs an API token. Add it in Settings.");
  // A proxy or load balancer answering for a server that is down.
  if (status === 502 || status === 503 || status === 504)
    return new ApiError(status, "unavailable", `Couldn't reach the Botyard server (${status}). Check that it is running.`);
  return new ApiError(status, "http_error", `The server returned an error (${status}).`);
}

const get = <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>("GET", path, { query, signal });
const post = <T>(path: string, body?: unknown) => request<T>("POST", path, { body: body ?? {} });
const put = <T>(path: string, body: unknown) => request<T>("PUT", path, { body });
const patch = <T>(path: string, body: unknown) => request<T>("PATCH", path, { body });
const del = (path: string) => request<Ok>("DELETE", path);

export const api = {
  health: () => get<Health>("/api/health"),

  settings: {
    get: () => get<SettingsView>("/api/settings"),
    testStorage: () => post<StorageTestResult>("/api/settings/storage/test"),
  },

  providers: {
    list: () => get<List<PublicProvider>>("/api/providers"),
    create: (input: ProviderInput) => post<PublicProvider>("/api/providers", input),
    update: (id: string, input: ProviderPatch) => patch<PublicProvider>(`/api/providers/${enc(id)}`, input),
    remove: (id: string) => del(`/api/providers/${enc(id)}`),
    test: (id: string) => post<{ ok: boolean; message: string; latencyMs?: number }>(`/api/providers/${enc(id)}/test`),
    models: (id: string) => get<List<ProviderModel>>(`/api/providers/${enc(id)}/models`),
  },

  bots: {
    list: () => get<List<Bot>>("/api/bots"),
    get: (id: string) => get<Bot>(`/api/bots/${enc(id)}`),
    create: (input: BotInput) => post<Bot>("/api/bots", input),
    update: (id: string, input: BotPatch) => patch<Bot>(`/api/bots/${enc(id)}`, input),
    remove: (id: string) => del(`/api/bots/${enc(id)}`),
    capabilities: (id: string) => get<BotCapabilities>(`/api/bots/${enc(id)}/capabilities`),
  },

  conversations: {
    list: (q?: { kind?: ConversationKind }) => get<List<Conversation>>("/api/conversations", q),
    get: (id: string) => get<Conversation>(`/api/conversations/${enc(id)}`),
    create: (input: ConversationInput) => post<Conversation>("/api/conversations", input),
    update: (id: string, input: ConversationPatch) => patch<Conversation>(`/api/conversations/${enc(id)}`, input),
    remove: (id: string) => del(`/api/conversations/${enc(id)}`),
    /**
     * Oldest first within a page. With `latest: true` the first page is the
     * newest messages and `cursor` pages older ones; without it `cursor` pages newer.
     */
    messages: (id: string, q?: { limit?: number; cursor?: string; latest?: boolean }, signal?: AbortSignal) =>
      get<List<Message>>(`/api/conversations/${enc(id)}/messages`, q && { ...q, latest: q.latest ? 1 : undefined }, signal),
    answerApproval: (id: string, input: ApprovalInput) => post<Ok>(`/api/conversations/${enc(id)}/approvals`, input),
  },

  computers: {
    list: () => get<List<Computer>>("/api/computers"),
    get: (id: string) => get<Computer>(`/api/computers/${enc(id)}`),
    start: (botId: string) => post<Computer>(`/api/bots/${enc(botId)}/computer/start`),
    stop: (id: string, opts: { force?: boolean; snapshot?: boolean } = {}) => post<Computer>(`/api/computers/${enc(id)}/stop`, opts),
    snapshot: (id: string) => post<Computer>(`/api/computers/${enc(id)}/snapshot`),
    exec: (id: string, input: { command: string; timeoutMs?: number }) => post<ExecResult>(`/api/computers/${enc(id)}/exec`, input),
    events: (q?: { limit?: number; computerId?: string }) => get<List<ComputerEvent>>("/api/computers/events", q),
  },

  coordinator: {
    policy: () => get<CoordinatorPolicy>("/api/coordinator/policy"),
    setPolicy: (policy: CoordinatorPolicy) => put<CoordinatorPolicy>("/api/coordinator/policy", policy),
  },

  routines: {
    list: () => get<List<Routine>>("/api/routines"),
    get: (id: string) => get<Routine>(`/api/routines/${enc(id)}`),
    create: (input: RoutineInput) => post<Routine>("/api/routines", input),
    update: (id: string, input: RoutinePatch) => patch<Routine>(`/api/routines/${enc(id)}`, input),
    remove: (id: string) => del(`/api/routines/${enc(id)}`),
    run: (id: string) => post<RoutineRun>(`/api/routines/${enc(id)}/run`),
    runs: (id: string, q?: { cursor?: string; limit?: number }) => get<List<RoutineRun>>(`/api/routines/${enc(id)}/runs`, q),
    describeCron: (cron: string, timezone?: string) => post<CronDescription>("/api/routines/describe-cron", { cron, timezone }),
  },

  webhooks: {
    list: () => get<List<PublicWebhookEndpoint>>("/api/webhooks"),
    get: (id: string) => get<PublicWebhookEndpoint>(`/api/webhooks/${enc(id)}`),
    /** `secret` is present only in this response. */
    create: (input: WebhookInput) => post<PublicWebhookEndpoint & { secret?: string }>("/api/webhooks", input),
    update: (id: string, input: WebhookPatch) => patch<PublicWebhookEndpoint>(`/api/webhooks/${enc(id)}`, input),
    remove: (id: string) => del(`/api/webhooks/${enc(id)}`),
    rotateSecret: (id: string) => post<{ secret: string }>(`/api/webhooks/${enc(id)}/rotate-secret`),
    deliveries: (id: string, q?: { cursor?: string; limit?: number }) =>
      get<List<WebhookDelivery>>(`/api/webhooks/${enc(id)}/deliveries`, q),
    delivery: (id: string, deliveryId: string) => get<WebhookDelivery>(`/api/webhooks/${enc(id)}/deliveries/${enc(deliveryId)}`),
    retryDelivery: (id: string, deliveryId: string) =>
      post<WebhookDelivery>(`/api/webhooks/${enc(id)}/deliveries/${enc(deliveryId)}/retry`),
  },

  /** Public webhook ingest (no API token needed). Handy for a "Send test event" button. */
  hooks: {
    send: (endpointId: string, body: string, headers: Record<string, string> = {}) =>
      request<WebhookAck>("POST", `/hooks/${enc(endpointId)}`, {
        body,
        auth: false,
        headers: { "Content-Type": "application/json", ...headers },
      }),
  },

  marketplace: {
    items: (q?: { type?: MarketplaceItemType; q?: string; category?: string }) =>
      get<List<MarketplaceItemSummary>>("/api/marketplace/items", q),
    item: (id: string) => get<MarketplaceItemDetail>(`/api/marketplace/items/${enc(id)}`),
    installs: () => get<List<PublicInstall>>("/api/installs"),
    install: (itemId: string, input: InstallInput) => put<PublicInstall>(`/api/installs/${enc(itemId)}`, input),
    uninstall: (itemId: string) => del(`/api/installs/${enc(itemId)}`),
    /** Re-fetches the remote registries (BOTYARD_REGISTRIES) and reports each one. */
    refresh: () => post<{ registries: RegistryReport[] }>("/api/marketplace/refresh"),
  },
} as const;

/** A plain sentence for any thrown value, for error states and toasts. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong.";
}
