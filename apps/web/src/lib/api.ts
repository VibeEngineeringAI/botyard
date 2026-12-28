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
  AccountPatch,
  ApprovalCancelInput,
  ApprovalInput,
  AuthConfig,
  Checkpoint,
  ExchangeInput,
  LoginInput,
  MemberCheckpoint,
  NotificationChannelInput,
  NotificationChannelPatch,
  PendingApprovalItem,
  PersonSummary,
  LoginResult,
  PublicNotificationChannel,
  PublicUser,
  SetupInput,
  UserInput,
  UserPatch,
  Bot,
  BotInput,
  BotPatch,
  Computer,
  ComputerBackups,
  ComputerEvent,
  ComputerUpdate,
  Conversation,
  ConversationListItem,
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
  ProviderBalance,
  ProviderInput,
  ProviderPatch,
  PublicInstall,
  PublicProvider,
  PublicWebhookEndpoint,
  QuickSetupInput,
  QuickSetupResult,
  RegistryReport,
  Routine,
  RoutineInput,
  RoutinePatch,
  RoutineRun,
  RoutineWithWebhook,
  SettingsView,
  SetupReport,
  StorageTestResult,
  WebhookAck,
  WebhookDelivery,
  WebhookInput,
  WebhookPatch,
} from "@botyard/core";
import type {
  ComplexityTier,
  ModelOutage,
  ModelPolicy,
  ModelPolicyInput,
  ModelPolicyPatch,
  ModelProfile,
  ModelProfileInput,
  ModelProfilePatch,
  PolicyPreview,
  PolicyPreviewInput,
  RoutingDecision,
  RoutingSummary,
  TaskKind,
  UsageBucket,
  UsageDimension,
  UsageReport,
  UsageSubjectMonth,
  VoiceAnswerInput,
  VoiceSessionCreateInput,
  VoiceSessionResponse,
  VoiceStatus,
  VoiceToolCallInput,
  VoiceToolCallResult,
  VoiceTranscriptInput,
  VoiceUsageSummary,
} from "@botyard/core";
import { apiUrl, authHeaders, captureSession, fetchCredentials } from "./connection.ts";
import { endSession } from "./session.ts";

export interface List<T> {
  items: T[];
  cursor?: string;
}
export interface Ok {
  ok: true;
}
/** `from` and `to` are UTC days as YYYY-MM-DD; `userId: "none"` means calls that belong to nobody. */
export interface UsageQuery {
  from: string;
  to: string;
  bucket: UsageBucket;
  by?: UsageDimension[];
  userId?: string;
  botId?: string;
  provider?: string;
  model?: string;
  task?: TaskKind;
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
  /**
   * Send this device's credentials (default). Off for public routes such as
   * `/hooks/...`. A 401 on an authenticated request ends the session.
   */
  auth?: boolean;
  /**
   * Public sign-in routes (config, login, setup, exchange): sent with the
   * cookie credentials mode so the browser keeps the session cookie the
   * response sets, but a 401 there is an answer (wrong password), not an ended session.
   */
  signIn?: boolean;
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
  // The session these credentials belong to: a 401 for it must not end a newer one.
  const session = captureSession();
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(opts.auth === false || opts.signIn ? {} : authHeaders()),
    ...opts.headers,
  };
  let body: BodyInit | undefined;
  if (opts.body instanceof Blob) {
    headers["Content-Type"] ??= opts.body.type || "application/octet-stream";
    body = opts.body;
  } else if (opts.body !== undefined) {
    headers["Content-Type"] ??= "application/json";
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetchImpl(apiUrl(withQuery(path, opts.query)), {
      method,
      headers,
      body,
      signal: opts.signal,
      credentials: opts.auth === false ? "omit" : fetchCredentials(),
    });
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
  if (!res.ok) {
    if (res.status === 401 && opts.auth !== false && !opts.signIn) endSession("expired", session);
    throw toApiError(res.status, data);
  }
  return data as T;
}

/**
 * `fetch` with this device's credentials, for the chat stream and the event
 * stream (which need the raw Response). A 401 ends the session like `request`.
 */
export async function authedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const session = captureSession();
  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(authHeaders())) headers.set(k, v);
  const res = await fetchImpl(input, { ...init, headers, credentials: fetchCredentials() });
  if (res.status === 401) endSession("expired", session);
  return res;
}

/**
 * A picture behind the API as a `data:` URL an <img> can show. The apps sign
 * in with a bearer token, which an <img> cannot send, so the bytes are fetched
 * here. Null when there is no picture.
 */
async function pictureDataUrl(path: string): Promise<string | null> {
  const res = await authedFetch(apiUrl(path));
  if (res.status === 404) return null;
  if (!res.ok) throw toApiError(res.status, await res.json().catch(() => undefined));
  const blob = await res.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new ApiError(0, "bad_response", "The picture could not be read."));
    reader.readAsDataURL(blob);
  });
}

/** The sentence for a 401 the server gave no reason for. */
export const SESSION_ENDED_MESSAGE = "Your session has ended. Sign in again.";

function toApiError(status: number, data: unknown): ApiError {
  const e = (data as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  if (e && typeof e.message === "string") {
    return new ApiError(status, typeof e.code === "string" ? e.code : "error", e.message);
  }
  if (status === 404) return new ApiError(status, "not_found", "This isn't available on the server yet.");
  if (status === 401) return new ApiError(status, "unauthorized", SESSION_ENDED_MESSAGE);
  if (status === 403) return new ApiError(status, "forbidden", "Only an admin can do this.");
  if (status === 429) return new ApiError(status, "rate_limited", "Too many attempts. Wait a minute and try again.");
  // A proxy or load balancer answering for a server that is down.
  if (status === 502 || status === 503 || status === 504)
    return new ApiError(status, "unavailable", `Couldn't reach the Botyard server (${status}). Check that it is running.`);
  return new ApiError(status, "http_error", `The server returned an error (${status}).`);
}

const get = <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>("GET", path, { query, signal });
/** Public auth routes: their 401s (a wrong password, a bad code) are answers, not an ended session. */
const publicPost = <T>(path: string, body: unknown) => request<T>("POST", path, { body, signIn: true });
const post = <T>(path: string, body?: unknown) => request<T>("POST", path, { body: body ?? {} });
const put = <T>(path: string, body: unknown) => request<T>("PUT", path, { body });
const patch = <T>(path: string, body: unknown) => request<T>("PATCH", path, { body });
const del = (path: string) => request<Ok>("DELETE", path);

/** What POST /api/providers/:id/test answers. `code` says which outcome it was. */
export interface ProviderTestResult {
  ok: boolean;
  code?: "ok" | "key_not_checked" | "no_key" | "key_rejected" | "rate_limited" | "timeout" | "unreachable" | "bad_response" | "provider_error";
  message: string;
  latencyMs?: number;
}

export const api = {
  health: () => get<Health>("/api/health"),

  auth: {
    // The page's origin lets the server say whether sign-in from here would be refused (origins.pageAccepted).
    config: () => request<AuthConfig>("GET", `/api/auth/config?origin=${enc(window.location.origin)}`, { signIn: true }),
    setup: (input: SetupInput) => publicPost<LoginResult>("/api/auth/setup", input),
    login: (input: LoginInput) => publicPost<LoginResult>("/api/auth/login", input),
    /** Trades the one-time code from a single sign-on deep link, with the verifier of the flow this device started. */
    exchange: (input: ExchangeInput) => publicPost<LoginResult>("/api/auth/exchange", input),
    logout: () => post<Ok>("/api/auth/logout"),
    /** Ends every session of the signed-in person, on every device (this one included). */
    logoutAll: () => post<Ok>("/api/auth/logout-all"),
    me: () => get<PublicUser>("/api/auth/me"),
    updateMe: (input: AccountPatch) => patch<PublicUser>("/api/auth/me", input),
    /** Your own picture as a `data:` URL, or null. `version` is the picture's id, so a new upload is fetched afresh. */
    picture: (version: string) => pictureDataUrl(withQuery("/api/auth/me/picture", { v: version })),
    setPicture: (image: Blob) => request<PublicUser>("PUT", "/api/auth/me/picture", { body: image }),
    removePicture: () => request<PublicUser>("DELETE", "/api/auth/me/picture"),
    /**
     * Where single sign-on starts. `redirect` is an app path (web) or the
     * `botyard://auth` deep link (desktop, mobile), which also needs the
     * `challenge` of the flow this device started (see lib/sso.ts). Opened by navigation, not fetch.
     */
    oidcStartUrl: (redirect: string, challenge?: string) => apiUrl(withQuery("/api/auth/oidc/start", { redirect, challenge })),
  },

  /** [admin] */
  users: {
    list: () => get<List<PublicUser>>("/api/users"),
    picture: (id: string, version: string) => pictureDataUrl(withQuery(`/api/users/${enc(id)}/picture`, { v: version })),
    removePicture: (id: string) => request<PublicUser>("DELETE", `/api/users/${enc(id)}/picture`),
    create: (input: UserInput) => post<PublicUser>("/api/users", input),
    update: (id: string, input: UserPatch) => patch<PublicUser>(`/api/users/${enc(id)}`, input),
    remove: (id: string) => del(`/api/users/${enc(id)}`),
  },

  settings: {
    get: () => get<SettingsView>("/api/settings"),
    setup: () => get<SetupReport>("/api/settings/setup"),
    testStorage: () => post<StorageTestResult>("/api/settings/storage/test"),
  },

  providers: {
    list: () => get<List<PublicProvider>>("/api/providers"),
    create: (input: ProviderInput) => post<PublicProvider>("/api/providers", input),
    update: (id: string, input: ProviderPatch) => patch<PublicProvider>(`/api/providers/${enc(id)}`, input),
    remove: (id: string) => del(`/api/providers/${enc(id)}`),
    test: (id: string) => post<ProviderTestResult>(`/api/providers/${enc(id)}/test`),
    balance: (id: string) => get<ProviderBalance>(`/api/providers/${enc(id)}/balance`),
    models: (id: string) => get<List<ProviderModel>>(`/api/providers/${enc(id)}/models`),
  },

  bots: {
    list: ({ signal }: { signal?: AbortSignal } = {}) => get<List<Bot>>("/api/bots", undefined, signal),
    get: (id: string) => get<Bot>(`/api/bots/${enc(id)}`),
    create: (input: BotInput) => post<Bot>("/api/bots", input),
    update: (id: string, input: BotPatch) => patch<Bot>(`/api/bots/${enc(id)}`, input),
    remove: (id: string) => del(`/api/bots/${enc(id)}`),
    /** Stops it answering, pauses its routines and stops its computer with its files saved. Idempotent. */
    archive: (id: string) => post<Bot>(`/api/bots/${enc(id)}/archive`),
    /** Undoes `archive` until `archived.purgeAt`; 404 after that. Idempotent. */
    /** With `archivedAt`, restores only that archive (409 `changed` otherwise). */
    restore: (id: string, archivedAt?: number) => post<Bot>(`/api/bots/${enc(id)}/restore`, archivedAt === undefined ? undefined : { archivedAt }),
    /** Back to the first-run instructions: the bot asks again what it is for. */
    restartSetup: (id: string) => post<Bot>(`/api/bots/${enc(id)}/setup/restart`),
    capabilities: (id: string) => get<BotCapabilities>(`/api/bots/${enc(id)}/capabilities`),
  },

  conversations: {
    list: (q?: { kind?: ConversationKind; shared?: boolean; limit?: number; cursor?: string }, signal?: AbortSignal) =>
      get<List<ConversationListItem>>("/api/conversations", q && { ...q, shared: q.shared ? 1 : undefined }, signal),
    read: (id: string, signal?: AbortSignal) => request<Ok>("POST", `/api/conversations/${enc(id)}/read`, { body: {}, signal }),
    get: (id: string) => get<Conversation>(`/api/conversations/${enc(id)}`),
    create: (input: ConversationInput) => post<Conversation>("/api/conversations", input),
    update: (id: string, input: ConversationPatch) => patch<Conversation>(`/api/conversations/${enc(id)}`, input),
    remove: (id: string) => del(`/api/conversations/${enc(id)}`),
    /** A group member who did not start the chat leaves it. 409 for its owner, who deletes it instead. */
    leave: (id: string) => post<Ok>(`/api/conversations/${enc(id)}/leave`),
    /**
     * Oldest first within a page. With `latest: true` the first page is the
     * newest messages and `cursor` pages older ones; without it `cursor` pages newer.
     */
    messages: (id: string, q?: { limit?: number; cursor?: string; latest?: boolean }, signal?: AbortSignal) =>
      get<List<Message>>(`/api/conversations/${enc(id)}/messages`, q && { ...q, latest: q.latest ? 1 : undefined }, signal),
    /** An empty chat with a bot in setup: the bot speaks first. Does nothing otherwise. */
    kickoff: (id: string) => post<{ started: boolean }>(`/api/conversations/${enc(id)}/kickoff`),
    answerApproval: (id: string, input: ApprovalInput) => post<Ok>(`/api/conversations/${enc(id)}/approvals`, input),
    cancelApproval: (id: string, input: ApprovalCancelInput = {}) => post<Ok>(`/api/conversations/${enc(id)}/approvals/cancel`, input),
    /** Stops the turn running in the conversation, from any device. `stopped: false` when nothing was running. */
    stop: (id: string) => post<{ stopped: boolean }>(`/api/conversations/${enc(id)}/stop`),
    /** Whether a bot is answering right now, for a client that lost its stream or its events. */
    turn: (id: string) => get<TurnState>(`/api/conversations/${enc(id)}/turn`),
    /** The people taking part (the owner and members), by name. */
    people: (id: string) => get<List<PersonSummary>>(`/api/conversations/${enc(id)}/people`),
    /** Newest first. Members get `MemberCheckpoint` (no model, no token counts). */
    checkpoints: (id: string) => get<List<Checkpoint | MemberCheckpoint>>(`/api/conversations/${enc(id)}/checkpoints`),
    /** Summarises older messages now. 409 when there is nothing to summarise yet. */
    compact: (id: string) => post<Checkpoint | MemberCheckpoint>(`/api/conversations/${enc(id)}/compact`),
    pin: (id: string, messageId: string, pinned: boolean) =>
      put<Message>(`/api/conversations/${enc(id)}/messages/${enc(messageId)}/pin`, { pinned }),
  },

  approvals: {
    list: () => get<List<PendingApprovalItem>>("/api/approvals"),
  },

  notifications: {
    channels: () => get<List<PublicNotificationChannel>>("/api/notifications/channels"),
    createChannel: (input: NotificationChannelInput) => post<PublicNotificationChannel>("/api/notifications/channels", input),
    updateChannel: (id: string, input: NotificationChannelPatch) => patch<PublicNotificationChannel>(`/api/notifications/channels/${enc(id)}`, input),
    removeChannel: (id: string) => del(`/api/notifications/channels/${enc(id)}`),
    testChannel: (id: string) => post<{ ok: boolean; message: string }>(`/api/notifications/channels/${enc(id)}/test`),
    vapidKey: () => get<{ publicKey: string }>("/api/notifications/vapid-key"),
  },

  computers: {
    list: ({ signal }: { signal?: AbortSignal } = {}) => get<List<Computer>>("/api/computers", undefined, signal),
    get: (id: string) => get<Computer>(`/api/computers/${enc(id)}`),
    /** `cold: true` boots with a fresh disk instead of the saved one; `discardDirty: true` discards unsaved local changes and restores the last snapshot (creator or admin). */
    start: (botId: string, body: { cold?: boolean; discardDirty?: boolean } = {}) => post<Computer>(`/api/bots/${enc(botId)}/computer/start`, body),
    stop: (id: string, opts: { force?: boolean; snapshot?: boolean } = {}) => post<Computer>(`/api/computers/${enc(id)}/stop`, opts),
    /** Stops it if it runs, then boots it again. `force`, `cold`, and `discardDirty` need the bot's creator or an admin. */
    restart: (id: string, body: { force?: boolean; snapshot?: boolean; cold?: boolean; discardDirty?: boolean } = {}) => post<Computer>(`/api/computers/${enc(id)}/restart`, body),
    snapshot: (id: string) => post<Computer>(`/api/computers/${enc(id)}/snapshot`),
    /** Restarts a running computer onto the newest base image. 409 `leased` while in use, unless `force` (bot creator or admin). */
    update: (id: string, opts: { force?: boolean } = {}) => post<ComputerUpdate>(`/api/computers/${enc(id)}/update`, opts),
    /** Pre-update backups, newest first. `configured` is false when the server has no backup bucket. */
    backups: (id: string) => get<ComputerBackups>(`/api/computers/${enc(id)}/backups`),
    /** Makes a backup the stopped computer's saved disk (bot creator or admin). */
    restoreBackup: (id: string, backupId: string) => post<Computer>(`/api/computers/${enc(id)}/backups/${enc(backupId)}/restore`),
    /** Aborting `signal` stops waiting for the answer; the command itself runs on until it exits or times out. */
    exec: (id: string, input: { command: string; timeoutMs?: number }, signal?: AbortSignal) =>
      request<ExecResult>("POST", `/api/computers/${enc(id)}/exec`, { body: input, signal }),
    events: (q?: { limit?: number; computerId?: string }) => get<List<ComputerEvent>>("/api/computers/events", q),
  },

  coordinator: {
    policy: () => get<CoordinatorPolicy>("/api/coordinator/policy"),
    setPolicy: (policy: CoordinatorPolicy) => put<CoordinatorPolicy>("/api/coordinator/policy", policy),
  },

  routines: {
    list: () => get<List<Routine>>("/api/routines"),
    get: (id: string) => get<Routine>(`/api/routines/${enc(id)}`),
    create: (input: RoutineInput) => post<RoutineWithWebhook>("/api/routines", input),
    update: (id: string, input: RoutinePatch) => patch<RoutineWithWebhook>(`/api/routines/${enc(id)}`, input),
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

  /** Admin only: the models the workspace may use and the policies that choose between them. */
  models: {
    outage: () => get<ModelOutage>("/api/models/outage"),
    profiles: () => get<List<ModelProfile>>("/api/models/profiles"),
    createProfile: (input: ModelProfileInput) => post<ModelProfile>("/api/models/profiles", input),
    updateProfile: (id: string, input: ModelProfilePatch) => patch<ModelProfile>(`/api/models/profiles/${enc(id)}`, input),
    removeProfile: (id: string) => del(`/api/models/profiles/${enc(id)}`),
    policies: () => get<List<ModelPolicy>>("/api/models/policies"),
    policy: (id: string) => get<ModelPolicy>(`/api/models/policies/${enc(id)}`),
    createPolicy: (input: ModelPolicyInput) => post<ModelPolicy>("/api/models/policies", input),
    updatePolicy: (id: string, input: ModelPolicyPatch) => patch<ModelPolicy>(`/api/models/policies/${enc(id)}`, input),
    removePolicy: (id: string) => del(`/api/models/policies/${enc(id)}`),
    makeDefault: (id: string) => post<ModelPolicy>(`/api/models/policies/${enc(id)}/default`),
    /** One-click setup: creates recommended profiles for a provider and populates a policy. */
    quickSetup: (input: QuickSetupInput) => post<QuickSetupResult>("/api/models/quick-setup", input),
    /** The text is used once by the server and not stored. */
    preview: (id: string, input: Partial<PolicyPreviewInput> & { text: string }) => post<PolicyPreview>(`/api/models/policies/${enc(id)}/preview`, input),
  },

  /** Admin only: why each model call went where it did. Metadata, never message text. */
  routing: {
    decisions: (q?: {
      cursor?: string; limit?: number; botId?: string; tier?: ComplexityTier; profileId?: string; task?: TaskKind; conversationId?: string;
      /** The person a call is counted for; `none` for calls that belong to nobody. */
      userId?: string; provider?: string; model?: string;
      /** Epoch milliseconds: calls that began at or after `since` and before `until`. */
      since?: number; until?: number;
    }) => get<List<RoutingDecision>>("/api/routing/decisions", q),
    decision: (id: string) => get<RoutingDecision>(`/api/routing/decisions/${enc(id)}`),
    summary: (days: number) => get<RoutingSummary>("/api/routing/summary", { days }),
    /** Pins a conversation to a complexity tier, or clears the pin with `null`. */
    pinConversationTier: (conversationId: string, tier: ComplexityTier | null) => put<Ok>(`/api/conversations/${enc(conversationId)}/tier`, { tier }),
  },

  /** Admin only: what the workspace's model calls added up to. Figures, never message text. */
  usage: {
    report: (q: UsageQuery) => get<UsageReport>("/api/usage", { ...q, by: q.by?.join(",") }),
    /** One person's or one bot's totals for a UTC month (`YYYY-MM`, default the current one). */
    subject: (kind: "user" | "bot", id: string, month?: string) => get<UsageSubjectMonth>(`/api/usage/subjects/${kind}/${enc(id)}`, { month }),
  },

  /** Live audio-to-audio voice sessions for a conversation. */
  voice: {
    status: (conversationId: string, botId?: string) =>
      get<VoiceStatus>(`/api/conversations/${enc(conversationId)}/voice/status`, botId ? { botId } : undefined),
    createSession: (conversationId: string, input: VoiceSessionCreateInput) =>
      post<VoiceSessionResponse>(`/api/conversations/${enc(conversationId)}/voice/sessions`, input),
    recordTranscript: (conversationId: string, sessionId: string, input: VoiceTranscriptInput) =>
      post<{ message: Message; duplicate: boolean }>(
        `/api/conversations/${enc(conversationId)}/voice/sessions/${enc(sessionId)}/transcript`,
        input,
      ),
    runTool: (conversationId: string, sessionId: string, input: VoiceToolCallInput) =>
      post<VoiceToolCallResult>(
        `/api/conversations/${enc(conversationId)}/voice/sessions/${enc(sessionId)}/tools`,
        input,
      ),
    /** Hanging up before the bot answered a spoken turn: the bot answers it in the text chat. */
    answer: (conversationId: string, sessionId: string, input: VoiceAnswerInput) =>
      post<{ started: boolean }>(`/api/conversations/${enc(conversationId)}/voice/sessions/${enc(sessionId)}/answer`, input),
    endSession: (conversationId: string, sessionId: string) =>
      del(`/api/conversations/${enc(conversationId)}/voice/sessions/${enc(sessionId)}`),
    /** Admin only: daily voice spend and duration tracked separately from text chat budgets. */
    usage: (day?: string) => get<VoiceUsageSummary>("/api/voice/usage", day ? { day } : undefined),
  },
} as const;

/** `GET /api/conversations/:id/turn`. `botId` is absent while the answering bot is still being chosen. */
export interface TurnState {
  active: boolean;
  botId?: string;
}

/** A plain sentence for any thrown value, for error states and toasts. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong.";
}
