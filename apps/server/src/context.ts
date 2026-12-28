import type { Hono } from "hono";
import type {
  BotCapabilities,
  WorkspaceMarketplace,
  Library,
  BotRunner,
  Compactor,
  ComputerCoordinator,
  DocumentStore,
  EventBus,
  JobQueue,
  MemoryService,
  ModelDirectory,
  ModelOutageService,
  NotificationService,
  ObjectStore,
  PendingActionService,
  RoutineRunner,
  StoragePlugin,
  TextModel,
  TextTurns,
  UsageService,
  Viewer,
  WebhookApprovals,
} from "@botyard/core";
import type { AuditLog } from "./lib/audit.ts";
import type { Logger } from "./lib/logger.ts";
import type { SecretKeyring } from "./lib/secrets.ts";
import type { Telemetry } from "./lib/telemetry.ts";

export interface Config {
  port: number;
  /** Base URL clients and webhook senders reach this server at. No trailing slash. */
  publicUrl: string;
  apiToken?: string;
  secretKey: string;
  dataDir: string;
  documents: string;
  objects: string;
  /** Stable id of this server process, used as the computer host id. */
  hostId: string;
  /** Raw environment, for storage drivers and modules that read their own settings. */
  env: Record<string, string | undefined>;
}

/**
 * Services modules publish for each other. A module sets its service in
 * `setup`; modules that need one read it lazily (at request or job time), so
 * setup order does not matter. Use `need()` to read one.
 */
export interface Services {
  coordinator?: ComputerCoordinator;
  runner?: BotRunner;
  /** Starts a text turn on a message another module stored (published by the chat module; voice calls use it). */
  turns?: TextTurns;
  capabilities?: BotCapabilities;
  marketplace?: WorkspaceMarketplace;
  library?: Library;
  memory?: MemoryService;
  queue?: JobQueue;
  routines?: RoutineRunner;
  webhooks?: WebhookApprovals;
  approvals?: PendingActionService;
  notifications?: NotificationService;
  models?: ModelDirectory;
  modelOutage?: ModelOutageService;
  usage?: UsageService;
  text?: TextModel;
  compactor?: Compactor;
  /** Who may see a conversation (published by the chat module; used to filter live events). */
  conversationAccess?: {
    visibleTo(viewer: Viewer, conversationId: string): Promise<boolean>;
    /**
     * Reads one conversation's access once and answers `visibleTo` for any number of viewers from
     * that read, so one event checked for many viewers costs one read. The caller decides how long
     * a reader may be kept.
     */
    readerFor?(conversationId: string): Promise<(viewer: Viewer) => Promise<boolean>>;
  };
  auth?: AuthService;
}

/** Sessions, provided by the auth module. The request middleware and the live event stream use it. */
export interface AuthService {
  /** The viewer behind a session token, or null when it is unknown, expired or its user cannot sign in. Renews the sliding expiry. */
  authenticate(token: string): Promise<AuthenticatedSession | null>;
  /** Whether a session (by id, the token's SHA-256) is still valid. */
  isSessionActive(sessionId: string): Promise<boolean>;
  /** Called in this process when a session is ended here (logout, password change, user disabled or deleted). */
  onSessionEnded(listener: (sessionId: string) => void): () => void;
}

export interface AuthenticatedSession {
  viewer: Viewer;
  sessionId: string;
  /** Set when this request moved the sliding expiry; browsers get a refreshed cookie. */
  renewedUntil?: number;
}

export type ShutdownPhase = "signal" | "drain" | "compute" | "store";

export interface AppContext {
  config: Config;
  docs: DocumentStore;
  objects: ObjectStore;
  /** Storage packages that were loaded, for the settings screen. */
  storagePlugins: Record<string, StoragePlugin>;
  /** Current time in epoch milliseconds. Tests replace it. */
  now: () => number;
  events: EventBus;
  secrets: SecretKeyring;
  telemetry: Telemetry;
  audit: AuditLog;
  services: Services;
  /** Names of the modules that finished setup. */
  modules: string[];
  /** Aborted as soon as server shutdown begins so streams, turns, and workers can cancel promptly. */
  shutdownSignal: AbortSignal;
  /** True once server shutdown has started. */
  isClosing(): boolean;
  /** Registers cleanup to run when the server stops in explicit phases (signal -> drain -> compute -> store). */
  onShutdown(fn: (remainingMs?: number) => Promise<void> | void, phase?: ShutdownPhase): void;
  /**
   * Modules that keep things owned by a person register cleanup here. The auth module runs them after deleting a
   * user and after disabling one (re-enabling restarts nothing), so a hook must only switch things off, unless
   * `reason` is `"deleting"`: only then is the person gone for good and what they owned may be destroyed.
   */
  userDeletedHooks: ((userId: string, reason?: "disabling" | "deleting") => Promise<void>)[];
  logger: Logger;
  log(scope: string, message: string, extra?: Record<string, unknown>): void;
}

/**
 * A server module owns one folder under `src/modules/<name>/` and nothing
 * outside it. `setup` registers its routes on the app and starts its workers.
 */
export interface ServerModule {
  name: string;
  setup(app: Hono, ctx: AppContext): Promise<void> | void;
}

/** Reads a service another module provides, or fails with a clear error. */
export function need<K extends keyof Services>(ctx: AppContext, name: K): NonNullable<Services[K]> {
  const service = ctx.services[name];
  if (!service) throw new HttpError(503, "service_unavailable", `The ${name} service is not available`);
  return service as NonNullable<Services[K]>;
}

/** Throw from a route handler to send `{ error: { code, message } }` with this status. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Facts a client can act on, sent as `error.details`. Never secret. */
  readonly details: Record<string, unknown> | undefined;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what: string) => new HttpError(404, "not_found", `${what} not found`);
