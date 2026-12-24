/**
 * Live screen session state machine, fan-out hub, and human-takeover arbitrator.
 *
 * Security invariants:
 * - Authoritative per-(computer, conversation) fencing epoch; every control transition bumps epoch.
 * - On human takeover: preempts bot actions, drains already-dispatched bot input at driver/runner,
 *   immediately revokes all non-controller viewer streams, and purges buffered frames before granting control.
 * - Human takeover streams are strictly controller-only (no bystander ever receives takeover pixels).
 * - Consent is bound to browser-reported origin and targetId; navigation invalidates pending consent.
 * - Watching alone holds no coordinator lease and never boots a stopped computer.
 */
import {
  ConditionFailedError,
  CoordinatorError,
  keys,
  type BrowserAction,
  type BrowserHandle,
  type BrowserInputEvent,
  type BrowserObservation,
  type BrowserProfileScope,
  type ComputerHandle,
  type ComputerScreenSummary,
  type HandbackDisclosure,
  type ScreenClaimOptions,
  type ScreenFrame,
  type ScreenMode,
  type ScreenReturnOptions,
  type ScreenService,
  type ScreenSession,
} from "@botyard/core";
import { randomUUID } from "node:crypto";
import { HttpError, type AppContext } from "../../context.ts";
import { BROWSER_VIEWPORT, BrowserDriverError, sanitizePageUrl } from "./browser.ts";
import type { GuestBrowser } from "./provider.ts";

export const DEFAULT_TAKEOVER_INACTIVITY_MS = 60_000;
export const DEFAULT_TAKEOVER_MAX_MS = 30 * 60_000;
export const DEFAULT_MAX_VIEWERS_PER_COMPUTER = 8;
export const DEFAULT_MAX_STREAMS_PER_SESSION = 2;
export const SCREEN_HEARTBEAT_MS = 15_000;
const MIRROR_GRACE_MS = 30_000;
const PENDING_TAKEOVER_TTL_MS = 5 * 60_000;
/** `get()` re-reads live page metadata from the browser at most this often per session. */
const INFO_CACHE_MS = 1_000;
/** A mirrored `returning-to-bot` document older than this belongs to a process that died mid-handback. */
const RETURNING_STALE_MS = 2 * MIRROR_GRACE_MS;

/**
 * The stored mirror carries the writing hub's instance id so a second API process can tell another process's
 * live takeover from its own. It never leaves the hub: every read path strips it.
 */
type MirrorDoc = ScreenSession & { owner?: string };

function withoutOwner(doc: MirrorDoc): ScreenSession {
  const { owner: _owner, ...session } = doc;
  return session;
}

function withoutPrivatePage(session: ScreenSession): ScreenSession {
  const { url: _u, origin: _o, title: _t, targetId: _tid, ...safe } = session;
  return safe;
}

/** Encoded bytes per frame object: the hub hands one frame object to every viewer, so it is encoded once. */
const encodedFrames = new WeakMap<ScreenFrame, Uint8Array>();

/**
 * Encodes one ScreenFrame record: u32BE headerLen | JSON header | u32BE jpegLen | jpeg bytes.
 * Frames are treated as immutable once sent, and the returned bytes must not be modified.
 */
export function encodeScreenFrame(frame: ScreenFrame): Uint8Array {
  const cached = encodedFrames.get(frame);
  if (cached) return cached;
  const headerObj: Record<string, unknown> = {
    seq: frame.seq,
    w: frame.w,
    h: frame.h,
    ts: frame.ts,
    mode: frame.mode,
    ...(frame.url !== undefined ? { url: frame.url } : {}),
    ...(frame.origin !== undefined ? { origin: frame.origin } : {}),
    ...(frame.title !== undefined ? { title: frame.title } : {}),
    ...(frame.targetId !== undefined ? { targetId: frame.targetId } : {}),
    ...(frame.heartbeat ? { heartbeat: true } : {}),
  };
  const headerBytes = Buffer.from(JSON.stringify(headerObj), "utf8");
  const jpeg = frame.jpeg ?? new Uint8Array(0);
  const out = new Uint8Array(4 + headerBytes.byteLength + 4 + jpeg.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, headerBytes.byteLength, false);
  out.set(headerBytes, 4);
  view.setUint32(4 + headerBytes.byteLength, jpeg.byteLength, false);
  if (jpeg.byteLength > 0) out.set(jpeg, 8 + headerBytes.byteLength);
  encodedFrames.set(frame, out);
  return out;
}

const MAX_FRAME_HEADER_BYTES = 64 * 1024;
const MAX_FRAME_JPEG_BYTES = 8 * 1024 * 1024;
const INITIAL_DECODE_BUFFER_BYTES = 64 * 1024;
const MAX_IDLE_DECODE_BUFFER_BYTES = 256 * 1024;

/**
 * Incremental decoder for encoded ScreenFrame records. Input accumulates in one growable buffer with read and
 * write offsets (capacity doubles; unread bytes move to the front only when space runs out), so decoding is
 * linear in the stream length however the bytes are chunked.
 */
export class ScreenFrameDecoder {
  private buf = new Uint8Array(INITIAL_DECODE_BUFFER_BYTES);
  private readOffset = 0;
  private writeOffset = 0;

  push(chunk: Uint8Array): void {
    const len = chunk.byteLength;
    if (len === 0) return;
    if (this.writeOffset + len > this.buf.byteLength) {
      const unread = this.writeOffset - this.readOffset;
      const needed = unread + len;
      if (needed <= this.buf.byteLength) {
        this.buf.copyWithin(0, this.readOffset, this.writeOffset);
      } else {
        let capacity = this.buf.byteLength * 2;
        while (capacity < needed) capacity *= 2;
        const next = new Uint8Array(capacity);
        next.set(this.buf.subarray(this.readOffset, this.writeOffset), 0);
        this.buf = next;
      }
      this.readOffset = 0;
      this.writeOffset = unread;
    }
    this.buf.set(chunk, this.writeOffset);
    this.writeOffset += len;
  }

  /** The next complete frame, or undefined until more bytes arrive. Throws on a record over the size limits. */
  next(): ScreenFrame | undefined {
    const available = this.writeOffset - this.readOffset;
    if (available < 4) return undefined;
    const view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    const headerLen = view.getUint32(this.readOffset, false);
    if (headerLen > MAX_FRAME_HEADER_BYTES) throw new Error("Frame header too large.");
    if (available < 8 + headerLen) return undefined;
    const jpegLen = view.getUint32(this.readOffset + 4 + headerLen, false);
    if (jpegLen > MAX_FRAME_JPEG_BYTES) throw new Error("Frame payload too large.");
    const total = 8 + headerLen + jpegLen;
    if (available < total) return undefined;
    const start = this.readOffset;
    const headerJson = Buffer.from(this.buf.buffer, this.buf.byteOffset + start + 4, headerLen).toString("utf8");
    // Copied out: the buffer is reused for later input.
    const jpeg = jpegLen > 0 ? this.buf.slice(start + 8 + headerLen, start + total) : undefined;
    this.readOffset += total;
    if (this.readOffset === this.writeOffset) {
      this.readOffset = 0;
      this.writeOffset = 0;
      if (this.buf.byteLength > MAX_IDLE_DECODE_BUFFER_BYTES) this.buf = new Uint8Array(INITIAL_DECODE_BUFFER_BYTES);
    }
    const header = JSON.parse(headerJson) as Omit<ScreenFrame, "jpeg">;
    return { ...header, ...(jpeg ? { jpeg } : {}) };
  }
}

/** Decodes a stream of encoded binary ScreenFrame records (used by RemoteGuest and tests). */
export function decodeScreenFrames(source: ReadableStream<Uint8Array>, signal?: AbortSignal): ReadableStream<ScreenFrame> {
  const decoder = new ScreenFrameDecoder();
  const reader = source.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
  };
  return new ReadableStream<ScreenFrame>({
    async pull(controller) {
      for (;;) {
        let frame: ScreenFrame | undefined;
        try {
          frame = decoder.next();
        } catch (error) {
          cleanup();
          controller.error(error);
          await reader.cancel().catch(() => {});
          return;
        }
        if (frame) {
          controller.enqueue(frame);
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        if (value) decoder.push(value);
      }
    },
    async cancel(reason) {
      cleanup();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

interface ViewerSubscription {
  id: number;
  userId: string;
  sessionId: string;
  /** Latest pending frame for drop-if-slow delivery. */
  pending: ScreenFrame | undefined;
  /** Resolves when a frame is ready or the viewer is closed. */
  wake?: () => void;
  closed: boolean;
  close: () => void;
}

interface PendingTakeoverBinding {
  requestId: string;
  origin?: string;
  targetId?: string;
  url?: string;
  title?: string;
  createdAt: number;
  invalidated: boolean;
}

interface SessionEntry {
  computerId: string;
  conversationId: string;
  session: ScreenSession;
  controllerSession?: string;
  /** Authoritative origin bound when takeover started (navigation away pauses input until re-consented). */
  consentOrigin?: string;
  /** True while a claim() transition is in progress (serializes claim/return and skips tick reconciliation). */
  claiming: boolean;
  /** Consecutive tick() observations where driver is in human-control with no live mirror doc. */
  orphanTicks: number;
  /** Mirror document version for CAS writes. */
  docVersion?: number;
  /** When `get()` last refreshed page metadata from the browser. */
  infoAt?: number;
  /** Active coordinator lease held during human-control. */
  lease?: ComputerHandle;
  leaseHeartbeat?: ReturnType<typeof setInterval>;
  lastControllerActivityAt: number;
  fromBotRequest: boolean;
  pendingTakeover?: PendingTakeoverBinding;
  /** Latest-frame-wins single-frame buffer (purged immediately on takeover). */
  latestFrame?: ScreenFrame;
  viewers: Set<ViewerSubscription>;
  upstreamAbort?: AbortController;
  preemptListeners: Set<(info: { by: string; epoch: number }) => void>;
}

export interface ScreenHubDeps {
  getBrowser: (computerId: string) => GuestBrowser | undefined;
  acquireLease: (botId: string, options: { holder: string; holderLabel?: string; signal?: AbortSignal }) => Promise<ComputerHandle>;
  getTakeoverMaxMs: () => Promise<number>;
  onAutoReturn?: (info: { computerId: string; conversationId: string; userId: string; name: string; note: string; disclosure: HandbackDisclosure; shouldContinue: boolean }) => Promise<void> | void;
  inactivityMs?: number;
  maxViewersPerComputer?: number;
  maxStreamsPerSession?: number;
  heartbeatMs?: number;
  leaseHeartbeatMs?: number;
}

export class ScreenHub implements ScreenService {
  private readonly ctx: AppContext;
  private readonly deps: ScreenHubDeps;
  private readonly sessions = new Map<string, SessionEntry>();
  /** Computers whose browser refused to start for good (too little memory), with the reason, until they stop. */
  private readonly refusals = new Map<string, string>();
  private readonly inactivityMs: number;
  private readonly maxViewersPerComputer: number;
  private readonly maxStreamsPerSession: number;
  private readonly heartbeatMs: number;
  private readonly leaseHeartbeatMs: number;
  /** This hub instance's id, written into mirror documents (see `MirrorDoc`). */
  private readonly owner = randomUUID();
  private nextViewerId = 1;

  constructor(ctx: AppContext, deps: ScreenHubDeps) {
    this.ctx = ctx;
    this.deps = deps;
    this.inactivityMs = deps.inactivityMs ?? DEFAULT_TAKEOVER_INACTIVITY_MS;
    this.maxViewersPerComputer = deps.maxViewersPerComputer
      ?? (Number(ctx.config.env.BOTYARD_BROWSER_MAX_VIEWERS) || DEFAULT_MAX_VIEWERS_PER_COMPUTER);
    this.maxStreamsPerSession = deps.maxStreamsPerSession ?? DEFAULT_MAX_STREAMS_PER_SESSION;
    this.heartbeatMs = deps.heartbeatMs ?? SCREEN_HEARTBEAT_MS;
    this.leaseHeartbeatMs = deps.leaseHeartbeatMs ?? 30_000;
  }

  private key(computerId: string, conversationId: string): string {
    return `${computerId}::${conversationId}`;
  }

  private getOrCreateEntry(computerId: string, conversationId: string, profile: BrowserProfileScope = "conversation"): SessionEntry {
    const k = this.key(computerId, conversationId);
    let entry = this.sessions.get(k);
    if (!entry) {
      entry = {
        computerId,
        conversationId,
        session: {
          computerId,
          conversationId,
          profile,
          mode: "idle",
          epoch: 0,
          width: BROWSER_VIEWPORT.width,
          height: BROWSER_VIEWPORT.height,
          updatedAt: this.ctx.now(),
        },
        claiming: false,
        orphanTicks: 0,
        lastControllerActivityAt: this.ctx.now(),
        fromBotRequest: false,
        viewers: new Set(),
        preemptListeners: new Set(),
      };
      this.sessions.set(k, entry);
    }
    return entry;
  }

  private async mirrorToStore(entry: SessionEntry, ttlMs?: number): Promise<void> {
    const pk = keys.computerScreens(entry.computerId);
    const sk = keys.screenSession(entry.conversationId);
    const expiresAt = ttlMs !== undefined ? this.ctx.now() + ttlMs + MIRROR_GRACE_MS : undefined;
    // Never write private takeover URL/origin/title/targetId into DocumentStore while in human-control or returning-to-bot.
    const isPrivate = entry.session.mode === "human-control" || entry.session.mode === "returning-to-bot";
    const docToStore: MirrorDoc = { ...(isPrivate ? withoutPrivatePage(entry.session) : entry.session), owner: this.owner };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.ctx.docs.put(pk, sk, docToStore, {
          condition: entry.docVersion !== undefined ? { version: entry.docVersion } : "absent",
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
        entry.docVersion = res.version;
        return;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        const existing = await this.ctx.docs.get<MirrorDoc>(pk, sk);
        if (!existing) {
          entry.docVersion = undefined;
          continue;
        }
        // Taking control is refused while another hub process holds a live takeover, whoever the controller is,
        // and while another user holds one anywhere.
        if (entry.session.mode === "human-control" && await this.isLivePrivateMirror(existing.data)) {
          const otherProcess = existing.data.owner !== undefined && existing.data.owner !== this.owner;
          const otherUser = existing.data.controller?.userId !== entry.session.controller?.userId;
          if (otherProcess || otherUser) {
            throw new HttpError(409, "control_conflict", `${existing.data.controller?.name ?? "Someone else"} already has control of the browser.`);
          }
        }
        entry.docVersion = existing.version;
      }
    }
    throw new HttpError(409, "control_conflict", "Concurrent browser control update. Please try again.");
  }

  /**
   * True for a mirrored `human-control`/`returning-to-bot` document that may still be live. A process that
   * crashed mid-takeover leaves one behind; past the takeover cap (or a short handback window) it is stale and
   * treated as idle, whatever the store's own expiry sweep has or has not done yet.
   */
  private async isLivePrivateMirror(doc: MirrorDoc): Promise<boolean> {
    const now = this.ctx.now();
    if (doc.mode === "returning-to-bot") return now - doc.updatedAt < RETURNING_STALE_MS;
    if (doc.mode !== "human-control" || !doc.controller) return false;
    const maxMs = await this.deps.getTakeoverMaxMs();
    return now - doc.controller.since < maxMs + MIRROR_GRACE_MS;
  }

  /**
   * Reads the mirror document. A stale private document is replaced (compare-and-set on its version, so a
   * concurrent live write wins) by a stripped idle one, and reported as that idle document.
   */
  private async readMirror(computerId: string, conversationId: string): Promise<MirrorDoc | null> {
    const pk = keys.computerScreens(computerId);
    const sk = keys.screenSession(conversationId);
    const stored = await this.ctx.docs.get<MirrorDoc>(pk, sk);
    if (!stored) return null;
    const data = stored.data;
    if ((data.mode !== "human-control" && data.mode !== "returning-to-bot") || await this.isLivePrivateMirror(data)) return data;
    const idle: MirrorDoc = { ...withoutPrivatePage(data), mode: "idle", controller: undefined, updatedAt: this.ctx.now() };
    await this.ctx.docs.put(pk, sk, idle, { condition: { version: stored.version } }).catch((error) => {
      if (!(error instanceof ConditionFailedError)) {
        this.ctx.log("coordinator", "could not clear a stale screen session mirror", { computerId, conversationId, error: String(error) });
      }
    });
    return idle;
  }

  /** Records browser-reported page metadata. The URL is always stored without query string or fragment. */
  private setPageMeta(entry: SessionEntry, meta: { url?: string; origin?: string; title?: string; targetId?: string }): void {
    const url = sanitizePageUrl(meta.url);
    if (url !== undefined) entry.session.url = url;
    if (meta.origin) entry.session.origin = meta.origin;
    if (meta.title !== undefined) entry.session.title = meta.title;
    if (meta.targetId) entry.session.targetId = meta.targetId;
  }

  /** Ends any private takeover state on the entry without publishing the takeover page to anyone. */
  private resetToIdle(entry: SessionEntry): void {
    entry.session = {
      ...withoutPrivatePage(entry.session),
      mode: "idle",
      controller: undefined,
      epoch: entry.session.epoch + 1,
      updatedAt: this.ctx.now(),
    };
    entry.controllerSession = undefined;
    entry.consentOrigin = undefined;
    entry.fromBotRequest = false;
    entry.latestFrame = undefined;
  }

  private publishChange(entry: SessionEntry): void {
    this.ctx.events.publish({
      type: "screen.changed",
      computerId: entry.computerId,
      conversationId: entry.conversationId,
      mode: entry.session.mode,
    });
  }

  private shapeForViewer(
    session: ScreenSession,
    viewer?: { userId: string; sessionId?: string },
    controllerSession?: string,
  ): ScreenSession {
    if (!viewer || (session.mode !== "human-control" && session.mode !== "returning-to-bot")) {
      return { ...session };
    }
    // Without both session ids there is no proof this viewer is the controlling tab: show the bystander view.
    const isController = Boolean(session.controller)
      && viewer.userId === session.controller?.userId
      && viewer.sessionId !== undefined
      && controllerSession !== undefined
      && viewer.sessionId === controllerSession;
    if (isController) return { ...session };
    // Never leak private takeover page URL, origin, title, or targetId to bystanders.
    return withoutPrivatePage(session);
  }

  async get(computerId: string, conversationId: string, viewer?: { userId: string; sessionId?: string }): Promise<ScreenSession | null> {
    const entry = this.sessions.get(this.key(computerId, conversationId));
    if (entry) {
      const browser = this.deps.getBrowser(computerId);
      const now = this.ctx.now();
      // Polling clients call this often; one browser round-trip per second per session is plenty.
      if (browser && (entry.infoAt === undefined || now - entry.infoAt >= INFO_CACHE_MS)) {
        entry.infoAt = now;
        const info = await browser.info(conversationId, { profile: entry.session.profile }).catch(() => undefined);
        if (info) {
          // Only the hub process that locally owns an active takeover (matching mode, controllerSession, and epoch)
          // may cache private takeover metadata. Any other hub (idle or bot-active) strips private fields and never
          // caches the stale local state across subsequent GETs.
          const driverIsPrivate = info.mode === "human-control" || info.mode === "returning-to-bot";
          const localOwnsTakeover =
            entry.session.mode === "human-control"
            && entry.controllerSession !== undefined
            && (info.epoch === undefined || info.epoch === entry.session.epoch);
          if (driverIsPrivate && !localOwnsTakeover) {
            entry.session = withoutPrivatePage(entry.session);
            entry.infoAt = undefined;
            const stored = await this.readMirror(computerId, conversationId).catch(() => null);
            if (stored && (stored.mode === "human-control" || stored.mode === "returning-to-bot")) {
              return this.shapeForViewer(withoutOwner(stored), viewer);
            }
            return withoutPrivatePage(entry.session);
          }
          this.setPageMeta(entry, info);
        }
      }
      return this.shapeForViewer(entry.session, viewer, entry.controllerSession);
    }
    const stored = await this.readMirror(computerId, conversationId);
    if (!stored) return null;
    const data = withoutOwner(stored);
    // Crashed API reload safety: if the computer is not live here, report idle; if it IS live (multi-process deploy),
    // preserve human-control status while stripping private page metadata (this process cannot prove who controls it).
    if (data.mode === "human-control" || data.mode === "returning-to-bot") {
      if (!this.deps.getBrowser(computerId)) {
        return { ...withoutPrivatePage(data), mode: "idle", controller: undefined };
      }
      return this.shapeForViewer(data, viewer);
    }
    return data;
  }

  listForComputer(computerId: string): ComputerScreenSummary[] {
    const out: ComputerScreenSummary[] = [];
    for (const entry of this.sessions.values()) {
      if (entry.computerId !== computerId) continue;
      if (entry.session.mode === "idle" && entry.viewers.size === 0 && !entry.session.url) continue;
      out.push({
        mode: entry.session.mode,
        conversationId: entry.conversationId,
        updatedAt: entry.session.updatedAt,
      });
    }
    return out;
  }

  isHumanControlled(computerId: string, conversationId: string): boolean {
    const entry = this.sessions.get(this.key(computerId, conversationId));
    return entry?.session.mode === "human-control" || entry?.session.mode === "returning-to-bot";
  }

  currentEpoch(computerId: string, conversationId: string): number {
    return this.sessions.get(this.key(computerId, conversationId))?.session.epoch ?? 0;
  }

  registerTakeoverRequest(
    computerId: string,
    conversationId: string,
    request: { requestId: string; origin?: string; targetId?: string; url?: string; title?: string },
  ): void {
    const entry = this.getOrCreateEntry(computerId, conversationId);
    const url = sanitizePageUrl(request.url);
    entry.pendingTakeover = {
      requestId: request.requestId,
      ...(request.origin !== undefined ? { origin: request.origin } : {}),
      ...(request.targetId !== undefined ? { targetId: request.targetId } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(request.title !== undefined ? { title: request.title } : {}),
      createdAt: this.ctx.now(),
      invalidated: false,
    };
    this.setPageMeta(entry, request);
    entry.session.updatedAt = this.ctx.now();
  }

  onPreempt(computerId: string, conversationId: string, listener: (info: { by: string; epoch: number }) => void): () => void {
    const entry = this.getOrCreateEntry(computerId, conversationId);
    entry.preemptListeners.add(listener);
    return () => { entry.preemptListeners.delete(listener); };
  }

  /** Immediately revokes all viewer streams except the specified controller and purges all buffered frames. */
  private revokeOtherViewersAndPurgeFrames(entry: SessionEntry, controllerUserId: string, controllerSession: string): void {
    entry.latestFrame = undefined;
    for (const viewer of [...entry.viewers]) {
      viewer.pending = undefined;
      if (viewer.userId !== controllerUserId || viewer.sessionId !== controllerSession) {
        viewer.close();
      }
    }
  }

  private releaseLease(entry: SessionEntry): void {
    if (entry.leaseHeartbeat) {
      clearInterval(entry.leaseHeartbeat);
      entry.leaseHeartbeat = undefined;
    }
    const lease = entry.lease;
    entry.lease = undefined;
    if (lease) {
      void lease.release().catch((err) => this.ctx.log("coordinator", "screen takeover lease release failed", { computerId: entry.computerId, error: String(err) }));
    }
  }

  async claim(computerId: string, botId: string, conversationId: string, options: ScreenClaimOptions): Promise<ScreenSession> {
    const entry = this.getOrCreateEntry(computerId, conversationId, options.profile);
    const now = this.ctx.now();

    if (entry.claiming || entry.session.mode === "returning-to-bot") {
      throw new HttpError(409, "control_conflict", "Browser control is transitioning. Try again in a moment.");
    }

    if (entry.session.mode === "human-control" && entry.session.controller) {
      if (entry.session.controller.userId !== options.userId || entry.controllerSession !== options.controllerSession) {
        throw new HttpError(409, "control_conflict", `${entry.session.controller.name} already has control of the browser.`);
      }
      // Same controller re-consenting (e.g. after cross-origin OAuth/SSO redirect) or renewing takeover.
      const browser = this.deps.getBrowser(computerId);
      if (browser && (options.expectedOrigin !== undefined || options.expectedTargetId !== undefined)) {
        try {
          const driverRes = await browser.control(conversationId, {
            action: "take",
            epoch: entry.session.epoch,
            controllerSession: options.controllerSession,
            userId: options.userId,
            profile: options.profile,
            ...(options.expectedOrigin !== undefined ? { expectedOrigin: options.expectedOrigin } : {}),
            ...(options.expectedTargetId !== undefined ? { expectedTargetId: options.expectedTargetId } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          });
          entry.consentOrigin = driverRes.origin;
          this.setPageMeta(entry, driverRes);
        } catch (error) {
          if (error instanceof BrowserDriverError && error.code === "consent_invalidated") {
            throw new HttpError(409, "consent_invalidated", error.message);
          }
          throw error;
        }
      }
      entry.lastControllerActivityAt = now;
      entry.session.updatedAt = now;
      return { ...entry.session };
    }

    // Validate consent binding against pending takeover request (expiring after 5 min) or last observed page before acquiring lease.
    if (entry.pendingTakeover && now - entry.pendingTakeover.createdAt > PENDING_TAKEOVER_TTL_MS) {
      entry.pendingTakeover = undefined;
    }
    const pending = entry.pendingTakeover;
    if (pending?.invalidated) {
      // Clear latched invalidation after surfacing once so a fresh review + click on the new page can proceed.
      entry.pendingTakeover = undefined;
      throw new HttpError(409, "consent_invalidated", "The page navigated after takeover was requested. Review the new page and try again.");
    }
    const expectedOrigin = options.expectedOrigin ?? pending?.origin ?? entry.session.origin;
    const expectedTargetId = options.expectedTargetId ?? pending?.targetId ?? entry.session.targetId;

    entry.claiming = true;
    try {
      // Acquire a coordinator lease so idle shutdown cannot stop the VM mid-login.
      const lease = await this.deps.acquireLease(botId, {
        holder: `screen:${conversationId}`,
        holderLabel: `${options.name} (browser)`,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      const browser = this.deps.getBrowser(computerId);
      if (!browser) {
        await lease.release().catch(() => {});
        throw new CoordinatorError("not_running", "This computer does not have a live browser.");
      }

      // Sync driver epoch (e.g. after API restart / remote reattach) before computing nextEpoch.
      const driverInfo = await browser.info(conversationId, { profile: options.profile, ...(options.signal ? { signal: options.signal } : {}) }).catch(() => undefined);
      if (driverInfo?.epoch !== undefined && driverInfo.epoch > entry.session.epoch) {
        entry.session.epoch = driverInfo.epoch;
      }
      const nextEpoch = entry.session.epoch + 1;
      // If the driver already has a takeover (another process's, joined by the same controller), a failure
      // below must not end it: only a takeover this call created is ever rolled back.
      const driverAlreadyControlled = driverInfo?.mode === "human-control";

      // Preempt driver/runner-side: enter transactional claiming state, reject new bot ops, drain in-flight bot input, verify origin/target.
      let driverRes: Awaited<ReturnType<GuestBrowser["control"]>>;
      try {
        driverRes = await browser.control(conversationId, {
          action: "take",
          epoch: nextEpoch,
          controllerSession: options.controllerSession,
          userId: options.userId,
          profile: options.profile,
          ...(expectedOrigin !== undefined ? { expectedOrigin } : {}),
          ...(expectedTargetId !== undefined ? { expectedTargetId } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (error) {
        await lease.release().catch(() => {});
        if (error instanceof BrowserDriverError && error.code === "consent_invalidated") {
          if (entry.pendingTakeover) entry.pendingTakeover.invalidated = true;
          throw new HttpError(409, "consent_invalidated", error.message);
        }
        if (error instanceof BrowserDriverError && error.code === "control_conflict") {
          throw new HttpError(409, "control_conflict", error.message);
        }
        // Transactional rollback: if the request aborted or timed out after the remote runner accepted `take`,
        // issue a rollback fenced on (controllerSession, userId) and exactly the epoch that take would commit.
        // Skipped if this hub has moved on (its epoch advanced) or the takeover predates this claim.
        if (!driverAlreadyControlled && entry.session.epoch < nextEpoch) {
          void browser.control(conversationId, {
            action: "return",
            epoch: nextEpoch,
            controllerSession: options.controllerSession,
            userId: options.userId,
            profile: options.profile,
            rollback: true,
            signal: AbortSignal.timeout(5_000),
          }).catch(() => {});
        }
        throw error;
      }

      // Immediately revoke all other viewer streams and purge buffered frames BEFORE publishing human-control!
      this.revokeOtherViewersAndPurgeFrames(entry, options.userId, options.controllerSession);

      entry.session = {
        ...entry.session,
        profile: options.profile,
        mode: "human-control",
        epoch: driverRes.epoch,
        controller: {
          userId: options.userId,
          name: options.name,
          since: now,
          // Human takeover streams are always strictly controller-only.
          private: true,
        },
        updatedAt: now,
      };
      this.setPageMeta(entry, driverRes);
      entry.controllerSession = options.controllerSession;
      entry.consentOrigin = driverRes.origin;
      entry.orphanTicks = 0;
      entry.lastControllerActivityAt = now;
      entry.fromBotRequest = Boolean(options.fromBotRequest || entry.pendingTakeover);
      entry.pendingTakeover = undefined;
      entry.lease = lease;
      entry.leaseHeartbeat = setInterval(() => {
        void lease.heartbeat().catch((err) => {
          this.ctx.log("coordinator", "screen takeover lease heartbeat failed", { computerId, error: String(err) });
        });
      }, this.leaseHeartbeatMs);
      entry.leaseHeartbeat.unref?.();

      const maxMs = await this.deps.getTakeoverMaxMs();
      try {
        await this.mirrorToStore(entry, maxMs);
      } catch (error) {
        // Revert ONLY our own claimed (epoch, controllerSession) if DocumentStore CAS found another active controller.
        this.releaseLease(entry);
        entry.session = { ...withoutPrivatePage(entry.session), mode: "idle", controller: undefined, updatedAt: this.ctx.now() };
        entry.controllerSession = undefined;
        entry.consentOrigin = undefined;
        if (!driverAlreadyControlled) {
          await browser.control(conversationId, {
            action: "return",
            epoch: driverRes.epoch,
            controllerSession: options.controllerSession,
            userId: options.userId,
            profile: options.profile,
            signal: AbortSignal.timeout(5_000),
          }).catch(() => {});
        }
        throw error;
      }

      // Restart any pre-existing upstream screencast with the new controller fence so driver-side enforcement stays satisfied.
      if (entry.viewers.size > 0) {
        entry.upstreamAbort?.abort();
        entry.upstreamAbort = undefined;
        this.ensureUpstreamScreencast(entry, browser);
      }

      for (const listener of [...entry.preemptListeners]) {
        try { listener({ by: options.name, epoch: entry.session.epoch }); } catch { /* ignore */ }
      }
      this.publishChange(entry);
      return { ...entry.session };
    } finally {
      entry.claiming = false;
    }
  }

  async returnControl(computerId: string, conversationId: string, options: ScreenReturnOptions): Promise<{
    session: ScreenSession;
    disclosure: HandbackDisclosure;
    shouldContinue: boolean;
    botRequest: boolean;
  }> {
    const entry = this.sessions.get(this.key(computerId, conversationId));
    if (!entry || entry.session.mode !== "human-control" || !entry.session.controller) {
      throw new HttpError(409, "not_in_control", "No human takeover is currently active.");
    }
    if (
      entry.session.controller.userId !== options.userId
      || (options.controllerSession !== undefined && entry.controllerSession !== undefined && entry.controllerSession !== options.controllerSession)
    ) {
      throw new HttpError(403, "not_controller", `Only ${entry.session.controller.name} can hand control back.`);
    }

    entry.session.mode = "returning-to-bot";
    entry.session.updatedAt = this.ctx.now();
    // Immediately abort the takeover upstream screencast and purge cached frames so no pre-handback
    // unredacted takeover frame can bleed into `latestFrame` or bystanders during handback!
    entry.upstreamAbort?.abort();
    entry.upstreamAbort = undefined;
    entry.latestFrame = undefined;
    this.publishChange(entry);

    const browser = this.deps.getBrowser(computerId);
    const currentEpoch = entry.session.epoch;
    const currentControllerSession = entry.controllerSession;
    let observation: BrowserObservation | undefined;
    let url = entry.session.url;
    let origin = entry.session.origin;
    let title = entry.session.title;
    let targetId = entry.session.targetId;
    const wasBotRequest = entry.fromBotRequest;

    try {
      if (browser) {
        try {
          const res = await browser.control(conversationId, {
            action: "return",
            epoch: currentEpoch,
            ...(currentControllerSession !== undefined ? { controllerSession: currentControllerSession } : {}),
            userId: options.userId,
            profile: entry.session.profile,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          observation = res.observation;
          url = res.url ?? url;
          origin = res.origin ?? origin;
          title = res.title ?? title;
          targetId = res.targetId ?? targetId;
          entry.session.epoch = res.epoch;
        } catch (error) {
          // If Chromium crashed or the driver session already exited human-control, reconcile epoch cleanly instead of 500.
          if (
            error instanceof BrowserDriverError
            && (error.code === "stale_fence" || error.code === "not_running" || error.code === "lifecycle_fenced")
          ) {
            const info = await browser.info(conversationId, { profile: entry.session.profile }).catch(() => undefined);
            entry.session.epoch = Math.max(currentEpoch + 1, info?.epoch ?? 0);
          } else {
            throw error;
          }
        }
      } else {
        entry.session.epoch = currentEpoch + 1;
      }
    } finally {
      const sanitizedUrl = sanitizePageUrl(url);
      entry.fromBotRequest = false;
      entry.controllerSession = undefined;
      entry.consentOrigin = undefined;
      entry.orphanTicks = 0;
      entry.latestFrame = undefined;
      entry.session = {
        ...entry.session,
        mode: "idle",
        controller: undefined,
        ...(sanitizedUrl !== undefined ? { url: sanitizedUrl } : {}),
        ...(origin !== undefined ? { origin } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(targetId !== undefined ? { targetId } : {}),
        updatedAt: this.ctx.now(),
      };
      this.releaseLease(entry);
      // A mirror left at human-control would keep other processes refusing viewers: retry once before giving up.
      await this.mirrorToStore(entry)
        .catch(() => this.mirrorToStore(entry))
        .catch((err) => {
          this.ctx.log("coordinator", "could not mirror screen session return", { computerId, conversationId, error: String(err) });
        });
      this.publishChange(entry);
      // Restart upstream screencast in idle mode if viewers are still attached.
      if (browser && entry.viewers.size > 0) {
        this.ensureUpstreamScreencast(entry, browser);
      }
    }

    const sanitizedDisclosureUrl = sanitizePageUrl(url);
    const shouldContinue = options.continueBot ?? wasBotRequest;
    const disclosure: HandbackDisclosure = {
      ...(sanitizedDisclosureUrl !== undefined ? { url: sanitizedDisclosureUrl } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(title !== undefined ? { title } : {}),
      screenshotIncluded: Boolean(observation?.screenshot),
      redacted: observation?.redacted ?? false,
      ...(observation ? { observation } : {}),
    };
    return {
      session: { ...entry.session },
      disclosure,
      shouldContinue,
      botRequest: wasBotRequest,
    };
  }

  async heartbeat(computerId: string, conversationId: string, userId: string, controllerSession?: string): Promise<ScreenSession> {
    const entry = this.sessions.get(this.key(computerId, conversationId));
    if (!entry || entry.session.mode !== "human-control" || !entry.session.controller) {
      throw new HttpError(409, "not_in_control", "No human takeover is currently active.");
    }
    if (
      entry.session.controller.userId !== userId
      || (controllerSession !== undefined && entry.controllerSession !== undefined && entry.controllerSession !== controllerSession)
    ) {
      throw new HttpError(403, "not_controller", "Only the active controller can renew takeover.");
    }
    entry.lastControllerActivityAt = this.ctx.now();
    entry.session.updatedAt = this.ctx.now();
    await entry.lease?.heartbeat().catch(() => {});
    return { ...entry.session };
  }

  private async endTakeoverOnInvalidation(entry: SessionEntry): Promise<void> {
    if (entry.session.mode !== "human-control") return;
    // The takeover page (its URL may carry OAuth codes) is dropped before the session turns public again.
    this.resetToIdle(entry);
    this.releaseLease(entry);
    await this.mirrorToStore(entry).catch((err) => {
      this.ctx.log("coordinator", "could not mirror ended screen takeover", { computerId: entry.computerId, conversationId: entry.conversationId, error: String(err) });
    });
    this.publishChange(entry);
  }

  async input(computerId: string, conversationId: string, options: {
    userId: string;
    controllerSession: string;
    epoch: number;
    events: BrowserInputEvent[];
    signal?: AbortSignal;
  }): Promise<{ ok: true; epoch: number }> {
    const entry = this.sessions.get(this.key(computerId, conversationId));
    if (!entry || entry.session.mode !== "human-control" || !entry.session.controller) {
      throw new HttpError(409, "not_in_control", "Take control of the browser before sending input.");
    }
    if (entry.session.controller.userId !== options.userId || entry.controllerSession !== options.controllerSession) {
      throw new HttpError(403, "not_controller", "Only the current controller can send browser input.");
    }
    if (entry.session.epoch !== options.epoch) {
      throw new HttpError(409, "stale_epoch", "Browser control epoch is out of date.");
    }
    const browser = this.deps.getBrowser(computerId);
    if (!browser) throw new CoordinatorError("not_running", "The computer is not running.");

    entry.lastControllerActivityAt = this.ctx.now();
    try {
      return await browser.input(conversationId, {
        fence: {
          actor: "human",
          epoch: options.epoch,
          userId: options.userId,
          controllerSession: options.controllerSession,
          ...(entry.session.targetId ? { targetId: entry.session.targetId } : {}),
        },
        events: options.events,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (error instanceof BrowserDriverError && error.code === "consent_invalidated") {
        // Keep control locked privately to the controller (OAuth/SSO/3DS safe!), refresh authoritative origin/URL,
        // and require explicit re-confirmation before accepting further keystrokes.
        const info = await browser.info(conversationId, { profile: entry.session.profile }).catch(() => undefined);
        if (info) this.setPageMeta(entry, info);
        entry.session.updatedAt = this.ctx.now();
        this.publishChange(entry);
        throw new HttpError(409, "consent_invalidated", error.message);
      }
      if (error instanceof BrowserDriverError && (error.code === "stale_fence" || error.code === "lifecycle_fenced")) {
        throw new HttpError(409, "stale_epoch", error.message);
      }
      if (error instanceof BrowserDriverError && error.code === "input_timeout") {
        throw new HttpError(504, "input_timeout", error.message);
      }
      throw error;
    }
  }

  private countComputerViewers(computerId: string): number {
    let total = 0;
    for (const entry of this.sessions.values()) {
      if (entry.computerId === computerId) total += entry.viewers.size;
    }
    return total;
  }

  private countSessionViewers(sessionId: string): number {
    let total = 0;
    for (const entry of this.sessions.values()) {
      for (const viewer of entry.viewers) {
        if (viewer.sessionId === sessionId) total++;
      }
    }
    return total;
  }

  private ensureUpstreamScreencast(entry: SessionEntry, browser: GuestBrowser): void {
    if (entry.upstreamAbort) return;
    const ac = new AbortController();
    entry.upstreamAbort = ac;
    const fence = entry.session.mode === "human-control" && entry.session.controller && entry.controllerSession
      ? {
        actor: "human" as const,
        epoch: entry.session.epoch,
        userId: entry.session.controller.userId,
        controllerSession: entry.controllerSession,
      }
      : {
        actor: "bot" as const,
        epoch: entry.session.epoch,
      };
    void (async () => {
      let reader: ReadableStreamDefaultReader<ScreenFrame> | undefined;
      let failure: unknown;
      try {
        const upstream = await browser.frames(entry.conversationId, {
          profile: entry.session.profile,
          fence,
          signal: ac.signal,
        });
        reader = upstream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || ac.signal.aborted) break;
          if (!value) continue;
          // Track authoritative origin/target changes from screencast metadata; navigation invalidates pending consent!
          if (value.origin && entry.pendingTakeover?.origin && value.origin !== entry.pendingTakeover.origin) {
            entry.pendingTakeover.invalidated = true;
          }
          if (value.targetId && entry.pendingTakeover?.targetId && value.targetId !== entry.pendingTakeover.targetId) {
            entry.pendingTakeover.invalidated = true;
          }
          // Never deliver or cache a frame captured during driver human-control once hub has left human-control!
          if (value.mode === "human-control" && entry.session.mode !== "human-control") {
            continue;
          }
          this.setPageMeta(entry, value);

          const isPrivateMode = entry.session.mode === "human-control" || entry.session.mode === "returning-to-bot" || entry.claiming;
          const { url: rawUrl, ...rest } = value;
          const url = sanitizePageUrl(rawUrl);
          const frame: ScreenFrame = { ...rest, ...(url !== undefined ? { url } : {}), mode: entry.session.mode };
          // Only cache latestFrame when NOT in private human-control / returning-to-bot / claiming.
          if (!isPrivateMode) {
            entry.latestFrame = frame;
          }
          for (const viewer of [...entry.viewers]) {
            if (isPrivateMode) {
              if (viewer.userId !== entry.session.controller?.userId || viewer.sessionId !== entry.controllerSession) {
                viewer.close();
                continue;
              }
            }
            // Latest-frame-wins per viewer: slow viewer drops older unsent frame without blocking hub.
            viewer.pending = frame;
            viewer.wake?.();
          }
        }
      } catch (error) {
        // Upstream failed to start, was fenced (private_takeover), Chromium died, or the computer stopped.
        failure = error;
      } finally {
        if (reader) {
          await reader.cancel().catch(() => {});
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
        const current = entry.upstreamAbort === ac;
        if (current) entry.upstreamAbort = undefined;
        // If Chromium crashed mid-takeover while the VM stayed running, reconcile and release lease cleanly!
        if (!ac.signal.aborted && entry.session.mode === "human-control") {
          const info = await browser.info(entry.conversationId, { profile: entry.session.profile }).catch(() => undefined);
          if (!info || info.mode !== "human-control") {
            await this.endTakeoverOnInvalidation(entry);
          }
        }
        if (failure instanceof BrowserDriverError && failure.code === "insufficient_memory") {
          this.refusals.set(entry.computerId, failure.message);
        }
        // Nothing feeds the attached viewers any more: end their streams so they reconnect (or see the refusal)
        // instead of heartbeats keeping them open on a blank or frozen screen. Not while control changes hands:
        // claim or handback aborts and restarts the upstream itself, with the new fence.
        if (
          current
          && !ac.signal.aborted
          && !entry.upstreamAbort
          && !entry.claiming
          && entry.session.mode !== "returning-to-bot"
        ) {
          if (failure !== undefined) {
            this.ctx.log("coordinator", "browser screen stream failed", {
              computerId: entry.computerId,
              conversationId: entry.conversationId,
              error: failure instanceof Error ? failure.message : String(failure),
            });
          }
          for (const viewer of [...entry.viewers]) viewer.close();
          entry.latestFrame = undefined;
        }
      }
    })();
  }

  private stopUpstreamIfNoViewers(entry: SessionEntry): void {
    if (entry.viewers.size === 0 && entry.upstreamAbort) {
      entry.upstreamAbort.abort();
      entry.upstreamAbort = undefined;
    }
  }

  async frames(
    computerId: string,
    conversationId: string,
    viewer: { userId: string; sessionId: string },
    signal: AbortSignal,
    options?: { profile?: BrowserProfileScope },
  ): Promise<ReadableStream<ScreenFrame>> {
    // Watching alone holds NO lease and NEVER boots a stopped computer.
    const browser = this.deps.getBrowser(computerId);
    if (!browser) {
      throw new CoordinatorError("not_running", "The computer is off.");
    }
    const refusal = this.refusals.get(computerId);
    if (refusal !== undefined) throw new HttpError(422, "insufficient_memory", refusal);
    const existingEntry = this.sessions.get(this.key(computerId, conversationId));
    // Multi-process safety: if this process does not hold an active takeover, check the mirrored doc
    // so a bystander landing on a second API process cannot attach to a private takeover stream.
    if (!existingEntry || existingEntry.session.mode !== "human-control") {
      const stored = await this.readMirror(computerId, conversationId);
      // A document this hub wrote is only as current as the in-memory entry, checked below.
      if (stored?.mode === "human-control" && stored.controller && stored.owner !== this.owner) {
        throw new HttpError(403, "private_takeover", `${stored.controller.name} is using the browser privately.`);
      }
      if (stored?.mode === "returning-to-bot" && stored.owner !== this.owner) {
        throw new HttpError(403, "private_takeover", "Browser control is transitioning.");
      }
    }

    const entry = this.getOrCreateEntry(computerId, conversationId, options?.profile);
    if (
      options?.profile
      && entry.session.profile !== options.profile
      && entry.session.mode === "idle"
      && entry.viewers.size === 0
      && !entry.upstreamAbort
      && !entry.claiming
    ) {
      entry.session.profile = options.profile;
    }

    // Human takeover streams are strictly controller-only (re-checked synchronously right before adding viewer).
    if (entry.claiming || entry.session.mode === "returning-to-bot") {
      throw new HttpError(403, "private_takeover", "Browser control is transitioning.");
    }
    if (entry.session.mode === "human-control" && entry.session.controller) {
      if (viewer.userId !== entry.session.controller.userId || viewer.sessionId !== entry.controllerSession) {
        throw new HttpError(403, "private_takeover", `${entry.session.controller.name} is using the browser privately.`);
      }
    }

    if (this.countComputerViewers(computerId) >= this.maxViewersPerComputer) {
      throw new HttpError(429, "too_many_viewers", "Too many viewers are watching this computer's screen.");
    }
    if (this.countSessionViewers(viewer.sessionId) >= this.maxStreamsPerSession) {
      throw new HttpError(429, "too_many_streams", "Too many browser streams are open for this session.");
    }

    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    const sub: ViewerSubscription = {
      id: this.nextViewerId++,
      userId: viewer.userId,
      sessionId: viewer.sessionId,
      // Only seed from latestFrame when NOT in human-control (buffered frames are purged on takeover).
      pending: entry.session.mode !== "human-control" ? entry.latestFrame : undefined,
      closed: false,
      close: () => {
        if (sub.closed) return;
        sub.closed = true;
        clearInterval(heartbeatTimer);
        entry.viewers.delete(sub);
        sub.pending = undefined;
        sub.wake?.();
        this.stopUpstreamIfNoViewers(entry);
      },
    };
    entry.viewers.add(sub);
    this.ensureUpstreamScreencast(entry, browser);

    let seq = 0;
    const onAbort = () => sub.close();
    if (signal.aborted) {
      sub.close();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    return new ReadableStream<ScreenFrame>({
      start: () => {
        // Aborted before the stream started: never arm a timer nothing would clear.
        if (sub.closed) return;
        heartbeatTimer = setInterval(() => {
          if (sub.closed) return;
          if (entry.session.mode === "human-control" && entry.session.controller?.userId === viewer.userId) {
            entry.lastControllerActivityAt = this.ctx.now();
          }
          if (!sub.pending) {
            sub.pending = {
              seq: ++seq,
              w: entry.session.width,
              h: entry.session.height,
              ts: this.ctx.now(),
              mode: entry.session.mode,
              ...(entry.session.url !== undefined ? { url: entry.session.url } : {}),
              ...(entry.session.origin !== undefined ? { origin: entry.session.origin } : {}),
              ...(entry.session.title !== undefined ? { title: entry.session.title } : {}),
              heartbeat: true,
            };
            sub.wake?.();
          }
        }, this.heartbeatMs);
        heartbeatTimer.unref?.();
      },
      async pull(controller) {
        for (;;) {
          if (sub.closed) {
            signal.removeEventListener("abort", onAbort);
            try { controller.close(); } catch { /* ignore */ }
            return;
          }
          if (sub.pending) {
            const frame = sub.pending;
            sub.pending = undefined;
            controller.enqueue(frame);
            return;
          }
          await new Promise<void>((resolve) => {
            sub.wake = () => {
              sub.wake = undefined;
              resolve();
            };
          });
        }
      },
      cancel() {
        signal.removeEventListener("abort", onAbort);
        sub.close();
      },
    });
  }

  async runBotAction(
    computerId: string,
    conversationId: string,
    options: {
      profile: BrowserProfileScope;
      handle: BrowserHandle;
      kind: "observe" | "act";
      screenshot?: boolean;
      action?: BrowserAction;
      refsEpoch?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ paused: true; by: string; epoch: number } | { paused: false; observation: BrowserObservation; epoch: number }> {
    const entry = this.getOrCreateEntry(computerId, conversationId, options.profile);
    if (entry.claiming || entry.session.mode === "human-control" || entry.session.mode === "returning-to-bot") {
      return { paused: true, by: entry.session.controller?.name ?? "A person", epoch: entry.session.epoch };
    }
    // Seed epoch from the live driver on a fresh hub entry (e.g. after API restart or guest reattach).
    if (entry.session.epoch === 0) {
      const browser = this.deps.getBrowser(computerId);
      const info = browser ? await browser.info(conversationId, { profile: options.profile, ...(options.signal ? { signal: options.signal } : {}) }).catch(() => undefined) : undefined;
      if (info?.mode === "human-control") {
        return { paused: true, by: entry.session.controller?.name ?? "A person", epoch: info.epoch ?? entry.session.epoch };
      }
      if (info?.epoch !== undefined && info.epoch > entry.session.epoch) {
        entry.session.epoch = info.epoch;
      }
    }

    const executeAttempt = async (epoch: number): Promise<BrowserObservation> => {
      const fence = {
        actor: "bot" as const,
        epoch,
        ...(entry.session.targetId ? { targetId: entry.session.targetId } : {}),
        ...(options.refsEpoch !== undefined ? { refsEpoch: options.refsEpoch } : {}),
      };
      return options.kind === "observe"
        ? await options.handle.observe(conversationId, {
          screenshot: options.screenshot ?? false,
          fence,
          profile: options.profile,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        : await options.handle.act(conversationId, options.action!, fence, {
          profile: options.profile,
          ...(options.signal ? { signal: options.signal } : {}),
        });
    };

    let epoch = entry.session.epoch;
    entry.session.mode = "bot-active";
    entry.session.updatedAt = this.ctx.now();
    this.publishChange(entry);

    try {
      let observation: BrowserObservation;
      try {
        observation = await executeAttempt(epoch);
      } catch (error) {
        // Resync once if driver epoch advanced (e.g. after remote reattach or failed claim) while NOT in human-control!
        if (error instanceof BrowserDriverError && error.code === "stale_fence") {
          const browser = this.deps.getBrowser(computerId);
          const info = browser ? await browser.info(conversationId, { profile: options.profile, ...(options.signal ? { signal: options.signal } : {}) }).catch(() => undefined) : undefined;
          if (info && info.mode !== "human-control" && info.epoch !== undefined && info.epoch > epoch) {
            entry.session.epoch = info.epoch;
            epoch = info.epoch;
            observation = await executeAttempt(epoch);
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      // Update session metadata from authoritative browser observation.
      this.setPageMeta(entry, observation);
      entry.session.width = observation.width;
      entry.session.height = observation.height;
      entry.session.updatedAt = this.ctx.now();

      const currentMode = (): ScreenMode => entry.session.mode;
      if (currentMode() === "bot-active") {
        entry.session.mode = "idle";
        this.publishChange(entry);
      }
      // If a human preempted during the final moments of the call, report paused.
      if (currentMode() === "human-control" || entry.session.epoch !== epoch) {
        return { paused: true, by: entry.session.controller?.name ?? "A person", epoch: entry.session.epoch };
      }
      return { paused: false, observation, epoch };
    } catch (error) {
      if (entry.session.mode === "bot-active") {
        entry.session.mode = "idle";
        this.publishChange(entry);
      }
      if (error instanceof BrowserDriverError && error.code === "stale_fence") {
        return { paused: true, by: entry.session.controller?.name ?? "A person", epoch: entry.session.epoch };
      }
      throw error;
    }
  }

  /** Called when a computer stops, restarts, or disconnects: closes streams, releases leases, fences sessions. */
  async onComputerStopped(computerId: string): Promise<void> {
    // Its next boot may have more memory.
    this.refusals.delete(computerId);
    for (const [k, entry] of [...this.sessions.entries()]) {
      if (entry.computerId !== computerId) continue;
      entry.upstreamAbort?.abort();
      entry.upstreamAbort = undefined;
      for (const viewer of [...entry.viewers]) viewer.close();
      entry.latestFrame = undefined;
      this.releaseLease(entry);
      if (entry.session.mode !== "idle") {
        this.resetToIdle(entry);
        await this.mirrorToStore(entry).catch((err) => {
          this.ctx.log("coordinator", "could not mirror stopped screen session", { computerId, conversationId: entry.conversationId, error: String(err) });
        });
        this.publishChange(entry);
      }
      this.sessions.delete(k);
    }
  }

  /** True when at least one conversation browser session is tracked in memory. */
  hasActiveSessions(): boolean {
    return this.sessions.size > 0;
  }

  /** Checks inactivity (60s with neither input nor open controller stream), max takeover cap (30 min), and driver/hub drift. */
  async tick(): Promise<void> {
    if (this.sessions.size === 0) return;
    const now = this.ctx.now();
    let cachedMaxMs: number | undefined;
    const getMaxMs = async () => {
      if (cachedMaxMs === undefined) cachedMaxMs = await this.deps.getTakeoverMaxMs();
      return cachedMaxMs;
    };
    for (const [k, entry] of [...this.sessions.entries()]) {
      if (entry.claiming) continue;
      if (entry.pendingTakeover && now - entry.pendingTakeover.createdAt > PENDING_TAKEOVER_TTL_MS) {
        entry.pendingTakeover = undefined;
      }
      if (entry.session.mode === "idle") {
        // Reconcile any driver stranded in human-control after an aborted claim ONLY after 2 consecutive ticks
        // observing no active mirror doc, so an in-flight claim on another process is never cancelled mid-setup.
        const browser = this.deps.getBrowser(entry.computerId);
        if (browser) {
          const info = await browser.info(entry.conversationId, { profile: entry.session.profile }).catch(() => undefined);
          if (info?.mode === "human-control") {
            const stored = await this.readMirror(entry.computerId, entry.conversationId).catch(() => null);
            if (!stored || stored.mode !== "human-control") {
              entry.orphanTicks++;
              if (entry.orphanTicks >= 2 && info.epoch !== undefined) {
                entry.orphanTicks = 0;
                // Compare-and-set on the driver epoch read above: a takeover that started since is never ended.
                const ended = await browser.control(entry.conversationId, {
                  action: "return",
                  epoch: info.epoch,
                  force: true,
                  profile: entry.session.profile,
                }).then(() => true, () => false);
                if (ended) {
                  // Whatever this entry learned about the orphaned takeover page is not for the idle session.
                  entry.session = { ...withoutPrivatePage(entry.session), epoch: Math.max(entry.session.epoch, info.epoch + 1), updatedAt: now };
                  entry.latestFrame = undefined;
                  this.publishChange(entry);
                }
              }
            } else {
              entry.orphanTicks = 0;
            }
          } else {
            entry.orphanTicks = 0;
            // Evict completely idle entries with no viewers, listeners, or pending takeover to avoid unbounded growth.
            if (entry.viewers.size === 0 && entry.preemptListeners.size === 0 && !entry.pendingTakeover && !entry.upstreamAbort) {
              this.sessions.delete(k);
            }
          }
        } else if (entry.viewers.size === 0 && entry.preemptListeners.size === 0 && !entry.pendingTakeover) {
          this.sessions.delete(k);
        }
        continue;
      }
      if (entry.session.mode !== "human-control" || !entry.session.controller) continue;
      const maxMs = await getMaxMs();
      const controller = entry.session.controller;
      const hasControllerStream = [...entry.viewers].some(
        (v) => v.userId === controller.userId && v.sessionId === entry.controllerSession && !v.closed,
      );
      const elapsed = now - controller.since;
      const idleFor = now - entry.lastControllerActivityAt;
      let reason: string | undefined;
      if (elapsed >= maxMs) {
        reason = "Control returned after reaching the maximum takeover duration.";
      } else if (!hasControllerStream && idleFor >= this.inactivityMs) {
        reason = "Control returned after inactivity.";
      }
      if (!reason) continue;
      try {
        const res = await this.returnControl(entry.computerId, entry.conversationId, {
          userId: controller.userId,
          ...(entry.controllerSession !== undefined ? { controllerSession: entry.controllerSession } : {}),
          note: reason,
        });
        await this.deps.onAutoReturn?.({
          computerId: entry.computerId,
          conversationId: entry.conversationId,
          userId: controller.userId,
          name: controller.name,
          note: reason,
          disclosure: res.disclosure,
          shouldContinue: res.shouldContinue,
        });
      } catch (err) {
        this.ctx.log("coordinator", "screen takeover auto-return failed", {
          computerId: entry.computerId,
          conversationId: entry.conversationId,
          error: String(err),
        });
      }
    }
  }
}
