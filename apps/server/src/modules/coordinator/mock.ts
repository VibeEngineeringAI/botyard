import { randomBytes } from "node:crypto";
import { copyFile, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CoordinatorError, type BrowserAction, type BrowserFence, type BrowserInputEvent, type BrowserObservation, type BrowserProfileScope, type ComputerSpec, type ExecResult, type GuestProcess, type ScreenFrame, type SpawnProcessOptions } from "@botyard/core";
import { authoritativeOriginOf, BROWSER_VIEWPORT, BrowserDriverError, sanitizePageUrl, validateBrowserUrl } from "./browser.ts";
import { fileStampOf, readKwsnapSidecar, writeKwsnapSidecar } from "./memory-save.ts";
import { ExportError, ImportError, SpawnError, guestFileLimit, outputLimit, truncated, type ComputerProvider, type Guest, type GuestBrowser, type GuestStats, type MemorySaveResult, type RestoreMemoryOptions } from "./provider.ts";
import { MAX_GUEST_STDIO_SESSIONS } from "./stdio-pipe.ts";

/** Minimal 1x1 JPEG bytes for offline tests. */
const MOCK_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43,
  0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09,
  0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
  0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29,
  0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27, 0x39, 0x3d, 0x38, 0x32,
  0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x08, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00,
  0x3f, 0x00, 0x7f, 0xff, 0xd9,
]);

function createMockBrowser(checkAlive: () => void): GuestBrowser {
  interface ConvState {
    url: string;
    origin: string;
    title: string;
    targetId: string;
    text: string;
    refsEpoch: number;
    epoch: number;
    mode: "idle" | "bot-active" | "human-control" | "returning-to-bot";
    controllerSession?: string;
    controllerUserId?: string;
    seq: number;
    listeners: Set<MockListener>;
  }
  interface MockListener {
    send: (f: ScreenFrame) => void;
    close: () => void;
    controllerSession?: string;
    userId?: string;
  }
  // Same rule as the real driver: during human control (or the handback) only the controller's stream gets pixels.
  const isController = (s: ConvState, l: { controllerSession?: string; userId?: string }) =>
    Boolean(s.controllerSession) && l.controllerSession === s.controllerSession && (!s.controllerUserId || l.userId === s.controllerUserId);
  const assertBot = (s: ConvState, fence: BrowserFence) => {
    if (fence.actor !== "bot" || s.mode === "human-control" || s.mode === "returning-to-bot" || fence.epoch < s.epoch) {
      throw new BrowserDriverError("stale_fence", "A person has control of the browser; bot action rejected.");
    }
  };
  const convs = new Map<string, ConvState>();
  let targetSeq = 1;
  const getConv = (id: string): ConvState => {
    let s = convs.get(id);
    if (!s) {
      s = {
        url: "about:blank",
        origin: "about:blank",
        title: "New Tab",
        targetId: `mock-target-${targetSeq++}`,
        text: '[e1] button "Continue"\n[e2] textbox "Search"',
        refsEpoch: 1,
        epoch: 0,
        mode: "idle",
        seq: 0,
        listeners: new Set(),
      };
      convs.set(id, s);
    }
    return s;
  };
  const emitFrame = (s: ConvState) => {
    const frame: ScreenFrame = {
      seq: ++s.seq,
      w: BROWSER_VIEWPORT.width,
      h: BROWSER_VIEWPORT.height,
      ts: Date.now(),
      mode: s.mode,
      url: s.url,
      origin: s.origin,
      title: s.title,
      targetId: s.targetId,
      jpeg: MOCK_JPEG,
    };
    for (const l of [...s.listeners]) {
      if (s.mode === "returning-to-bot") continue;
      if (s.mode === "human-control" && !isController(s, l)) {
        l.close();
        continue;
      }
      l.send(frame);
    }
  };
  const obsOf = (s: ConvState, screenshot: boolean, redact?: boolean): BrowserObservation => ({
    url: redact ? sanitizePageUrl(s.url) ?? s.origin : s.url,
    origin: s.origin,
    title: s.title,
    targetId: s.targetId,
    tabs: [{ index: 0, title: s.title, url: s.url, active: true }],
    text: s.text,
    refsEpoch: s.refsEpoch,
    ...(screenshot ? { screenshot: new Uint8Array(MOCK_JPEG) } : {}),
    width: BROWSER_VIEWPORT.width,
    height: BROWSER_VIEWPORT.height,
    scale: 1,
    ...(redact ? { redacted: true } : {}),
  });
  return {
    async observe(conversationId, options) {
      checkAlive();
      const s = getConv(conversationId);
      assertBot(s, options.fence);
      s.refsEpoch++;
      return obsOf(s, options.screenshot, options.redact);
    },
    async act(conversationId, action: BrowserAction, fence: BrowserFence, _opts?: { profile?: BrowserProfileScope; signal?: AbortSignal }) {
      checkAlive();
      const s = getConv(conversationId);
      assertBot(s, fence);
      if (fence.refsEpoch !== undefined && fence.refsEpoch !== s.refsEpoch && ("ref" in action && action.ref)) {
        throw new BrowserDriverError("stale_ref", "Element references are from an earlier page state. Call browser_snapshot to get fresh refs.");
      }
      if (action.kind === "open") {
        s.url = validateBrowserUrl(action.url);
        s.origin = authoritativeOriginOf(s.url);
        s.title = `Page at ${s.origin}`;
        s.text = `heading "${s.title}"\n[e1] button "Submit"\n[e2] textbox "Input"`;
      } else if (action.kind === "type") {
        s.text = `${s.text}\nStaticText "Typed: ${action.text.slice(0, 60)}"`;
      } else if (action.kind === "click" && action.ref && !/^e[12]$/.test(action.ref)) {
        throw new BrowserDriverError("stale_ref", `Element reference "${action.ref}" is stale or unknown. Call browser_snapshot to get fresh refs.`);
      }
      s.refsEpoch++;
      emitFrame(s);
      return obsOf(s, false);
    },
    async info(conversationId) {
      checkAlive();
      const s = getConv(conversationId);
      return { url: s.url, origin: s.origin, title: s.title, targetId: s.targetId, mode: s.mode, epoch: s.epoch };
    },
    async control(conversationId, options) {
      checkAlive();
      const s = getConv(conversationId);
      if (options.action === "take") {
        if (!options.controllerSession) {
          throw new BrowserDriverError("stale_fence", "Controller session is required for human takeover.");
        }
        if (s.mode === "returning-to-bot") {
          throw new BrowserDriverError("control_conflict", "Browser control is currently being handed back. Try again in a moment.");
        }
        if (s.mode === "human-control") {
          if (s.controllerSession !== options.controllerSession || s.controllerUserId !== options.userId) {
            throw new BrowserDriverError("control_conflict", "Another controller already has control of the browser.");
          }
          return { ok: true, epoch: s.epoch, url: s.url, origin: s.origin, title: s.title, targetId: s.targetId };
        }
        if (options.expectedOrigin !== undefined && s.origin !== options.expectedOrigin) {
          throw new BrowserDriverError("consent_invalidated", `The page navigated to a different origin (${s.origin}) before takeover started.`);
        }
        if (options.expectedTargetId !== undefined && s.targetId !== options.expectedTargetId) {
          throw new BrowserDriverError("consent_invalidated", "The browser tab changed before takeover started.");
        }
        s.mode = "human-control";
        s.epoch = Math.max(s.epoch + 1, options.epoch);
        s.controllerSession = options.controllerSession;
        s.controllerUserId = options.userId;
        s.refsEpoch++;
        for (const l of [...s.listeners]) if (!isController(s, l)) l.close();
        return { ok: true, epoch: s.epoch, url: s.url, origin: s.origin, title: s.title, targetId: s.targetId };
      }
      // Rollbacks and orphan reconciliation (force) are compare-and-set on the exact epoch, like the real driver.
      if (s.mode !== "human-control" || options.epoch !== s.epoch) {
        throw new BrowserDriverError("stale_fence", "Stale browser control epoch.");
      }
      if (!options.force && (!s.controllerSession || options.controllerSession !== s.controllerSession || (s.controllerUserId && options.userId !== s.controllerUserId))) {
        throw new BrowserDriverError("stale_fence", "Controller session does not match the active takeover.");
      }
      s.mode = "returning-to-bot";
      for (const l of [...s.listeners]) if (!isController(s, l)) l.close();
      const observation = obsOf(s, true, true);
      s.mode = "idle";
      s.controllerSession = undefined;
      s.controllerUserId = undefined;
      s.epoch = Math.max(s.epoch + 1, options.epoch + 1);
      return { ok: true, epoch: s.epoch, url: observation.url, origin: s.origin, title: s.title, targetId: s.targetId, observation };
    },
    async input(conversationId, options: { fence: BrowserFence; events: BrowserInputEvent[]; signal?: AbortSignal }) {
      checkAlive();
      const s = getConv(conversationId);
      if (options.fence.actor !== "human" || s.mode !== "human-control" || options.fence.epoch !== s.epoch || !s.controllerSession || options.fence.controllerSession !== s.controllerSession) {
        throw new BrowserDriverError("stale_fence", "Stale browser control epoch.");
      }
      if (s.controllerUserId && options.fence.userId !== s.controllerUserId) {
        throw new BrowserDriverError("stale_fence", "Only the current controller can send browser input.");
      }
      emitFrame(s);
      return { ok: true, epoch: s.epoch };
    },
    async frames(conversationId, options) {
      checkAlive();
      const s = getConv(conversationId);
      if (s.mode === "returning-to-bot") {
        throw new BrowserDriverError("private_takeover", "Browser control is transitioning.");
      }
      if (s.mode === "human-control") {
        const f = options.fence;
        const ok = f?.actor === "human" && f.epoch === s.epoch && Boolean(s.controllerSession) && f.controllerSession === s.controllerSession && (!s.controllerUserId || f.userId === s.controllerUserId);
        if (!ok) {
          throw new BrowserDriverError("private_takeover", "Another participant is using the browser privately.");
        }
      }
      let listener: MockListener | undefined;
      return new ReadableStream<ScreenFrame>({
        start(controller) {
          const l: MockListener = {
            send: (f) => { try { controller.enqueue(f); } catch { /* ignore */ } },
            close: () => {
              s.listeners.delete(l);
              try { controller.close(); } catch { /* ignore */ }
            },
            ...(options.fence?.controllerSession !== undefined ? { controllerSession: options.fence.controllerSession } : {}),
            ...(options.fence?.userId !== undefined ? { userId: options.fence.userId } : {}),
          };
          listener = l;
          s.listeners.add(l);
          controller.enqueue({
            seq: ++s.seq,
            w: BROWSER_VIEWPORT.width,
            h: BROWSER_VIEWPORT.height,
            ts: Date.now(),
            mode: s.mode,
            url: s.url,
            origin: s.origin,
            title: s.title,
            targetId: s.targetId,
            jpeg: MOCK_JPEG,
          });
          options.signal.addEventListener("abort", () => l.close(), { once: true });
        },
        cancel() {
          if (listener) s.listeners.delete(listener);
        },
      });
    },
    async fenceLifecycle() {
      for (const s of convs.values()) {
        s.epoch++;
        s.mode = "idle";
        s.controllerSession = undefined;
        s.controllerUserId = undefined;
      }
    },
  };
}

/**
 * The mock's disk is a JSON list of [path, base64] pairs. Anything else at that
 * path (a real VM image restored from a snapshot an unkernel computer made, for
 * instance) is ignored and the mock starts with an empty disk. Returns null when
 * there is no usable mock disk.
 */
async function readMockDisk(disk: string): Promise<Map<string, string> | null> {
  let handle;
  try {
    handle = await open(disk, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const head = Buffer.alloc(1);
    const { bytesRead } = await handle.read(head, 0, 1, 0);
    if (bytesRead === 0 || head[0] !== 0x5b /* [ */) return null;
  } finally {
    await handle.close();
  }
  try {
    const entries: unknown = JSON.parse(await readFile(disk, "utf8"));
    if (Array.isArray(entries) && entries.every(e => Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string")) {
      return new Map(entries as [string, string][]);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return null;
}

export type MockSpawnHandler = (
  command: string,
  args: string[],
  options: SpawnProcessOptions,
  context: {
    checkAlive: () => void;
    lifetime: AbortSignal;
    readFile: (path: string) => Promise<Uint8Array>;
    writeFile: (path: string, content: string | Uint8Array) => Promise<void>;
  },
) => Promise<GuestProcess> | GuestProcess;

export interface MockProviderOptions {
  /** Enable simulated unkernel memory saves and resumes with `.kwsnap` generation enforcement. Default false. */
  memorySaves?: boolean;
  /** Simulated vCPU count reported for memory save compatibility checks. Default 1. */
  cpus?: number;
}

interface MockMemorySnapshot {
  version: 1;
  uid: string;
  gen: number;
  stamp: string;
  memoryMiB: number;
  diskMiB: number;
  distro: string;
  network: boolean;
  cpus: number;
  image?: string;
  memState: [string, string][];
}

export class MockProvider implements ComputerProvider {
  readonly name = "mock";
  boots = 0;
  resumes = 0;
  memorySaveCalls = 0;
  bootDelayMs = 0;
  failBoots = 0;
  failSaveMemory = 0;
  failResume = 0;
  memorySaves: boolean;
  cpus: number;
  /** When set, guests report this as their resource use. */
  stats?: GuestStats;
  /** Raise it to give later boots a new base image. */
  imageVersion = 1;
  /** Optional handler for `guest.spawn()` in offline tests (e.g. mock stdio MCP servers). */
  onSpawn?: MockSpawnHandler;
  /** Optional test hook run inside `guest.saveMemory()` before writing `target`. */
  onSaveMemory?: (target: string, options?: { signal?: AbortSignal }) => Promise<void> | void;
  constructor(options: MockProviderOptions = {}) {
    this.memorySaves = options.memorySaves ?? false;
    this.cpus = options.cpus ?? 1;
  }
  cpusFor(_distro: string) { return this.cpus; }
  currentImage(distro: string) {
    return Promise.resolve(distro === "none" ? undefined : `mock-${distro}:${this.imageVersion}`);
  }
  async boot(
    spec: ComputerSpec,
    disk: string,
    signal: AbortSignal,
    options: { keepFreeBytes?: number; computerId?: string; cold?: boolean; hostId?: string; ownerSession?: string; incarnation?: string; restore?: RestoreMemoryOptions } = {},
  ): Promise<Guest> {
    signal.throwIfAborted();
    const image = await this.currentImage(spec.distro);
    this.boots++;
    if (this.bootDelayMs) await delay(this.bootDelayMs, undefined, { signal });
    if (this.failBoots > 0) {
      this.failBoots--;
      throw new Error("Mock boot failed.");
    }
    let files = await readMockDisk(disk);
    if (!files) {
      files = new Map();
      await writeFile(disk, "[]", { mode: 0o600 });
    }
    const state = files;
    let memState = new Map<string, string>();
    let resumed = false;
    let resumeFallbackReason: string | undefined;
    let sidecar = this.memorySaves ? await readKwsnapSidecar(disk) : undefined;
    let diskUid = sidecar?.uid;
    let diskGen = sidecar?.gen ?? 0;
    let sealed = true;

    if (this.memorySaves && options.restore) {
      if (this.failResume > 0) {
        this.failResume--;
        resumeFallbackReason = "Saved memory could not be resumed, so the computer booted fresh from its disk.";
      } else if (!options.restore.path) {
        resumeFallbackReason = "The saved memory file was not available, so the computer booted from its disk.";
      } else {
        try {
          const snap = JSON.parse(await readFile(options.restore.path, "utf8")) as MockMemorySnapshot;
          const liveStamp = await fileStampOf(disk);
          const expectedStamp = options.restore.restoredDiskStamp ?? snap.stamp;
          if (snap.version !== 1) {
            resumeFallbackReason = "The saved memory was unreadable, so the computer booted from its disk.";
          } else if (!sidecar || sidecar.uid !== snap.uid || sidecar.uid !== options.restore.diskUid) {
            resumeFallbackReason = "The computer's disk changed after its memory was saved, so it booted fresh from its disk.";
          } else if (sidecar.gen !== snap.gen || sidecar.gen !== options.restore.diskGen) {
            resumeFallbackReason = "The computer's disk changed after its memory was saved, so it booted fresh from its disk.";
          } else if (liveStamp !== expectedStamp) {
            resumeFallbackReason = "The computer's disk changed after its memory was saved, so it booted fresh from its disk.";
          } else if (snap.memoryMiB !== spec.memoryMiB) {
            resumeFallbackReason = "The computer's memory size changed since it was saved, so it booted fresh from its disk.";
          } else if (snap.diskMiB !== spec.diskMiB) {
            resumeFallbackReason = "The computer's disk changed size, so it booted fresh from its disk.";
          } else if (snap.cpus !== this.cpus) {
            resumeFallbackReason = "The computer's CPU count changed since it was saved, so it booted fresh from its disk.";
          } else if (snap.distro !== spec.distro || snap.image !== image) {
            resumeFallbackReason = "The computer's base image changed since its memory was saved, so it booted fresh from its disk.";
          } else if (snap.network !== spec.network) {
            resumeFallbackReason = "The computer's device configuration changed since its memory was saved, so it booted fresh from its disk.";
          } else {
            memState = new Map(snap.memState);
            resumed = true;
            this.resumes++;
          }
        } catch {
          resumeFallbackReason = "The saved memory was unreadable, so the computer booted from its disk.";
        }
      }
    }

    const markDiskWritten = async () => {
      if (!this.memorySaves) return;
      if (sealed) {
        diskGen++;
        sealed = false;
        if (diskUid !== undefined) {
          await writeKwsnapSidecar(disk, diskUid, diskGen);
        }
      }
    };
    let resolve!: () => void;
    const exited = new Promise<void>(done => { resolve = done; });
    const lifetime = new AbortController();
    function check() {
      if (lifetime.signal.aborted) throw new CoordinatorError("not_running", "The computer has stopped.");
    }
    async function flush() {
      await writeFile(disk + ".tmp", JSON.stringify([...state]), { mode: 0o600 });
      await rename(disk + ".tmp", disk);
    }
    function kill() {
      lifetime.abort();
      for (const proc of [...activeProcesses]) {
        void proc.close();
      }
      activeProcesses.clear();
      resolve();
      return Promise.resolve();
    }
    const activeProcesses = new Set<GuestProcess>();
    let pendingSpawns = 0;
    const onSpawn = this.onSpawn;
    const browser = createMockBrowser(check);
    const providerRef = this;
    const guest: Guest = {
      image, exited, kill, browser,
      ...(resumed ? { resumed: true } : {}),
      ...(resumeFallbackReason ? { resumeFallbackReason } : {}),
      ...(this.stats ? { stats: async () => ({ ...this.stats }) } : {}),
      ...(this.memorySaves ? {
        async saveMemory(target: string, saveOptions?: { signal?: AbortSignal }): Promise<MemorySaveResult> {
          check();
          saveOptions?.signal?.throwIfAborted();
          providerRef.memorySaveCalls++;
          if (providerRef.onSaveMemory) {
            await providerRef.onSaveMemory(target, saveOptions);
          }
          saveOptions?.signal?.throwIfAborted();
          if (providerRef.failSaveMemory > 0) {
            providerRef.failSaveMemory--;
            throw new Error("Mock memory save failed.");
          }
          await flush();
          diskUid ??= randomBytes(16).toString("hex");
          await writeKwsnapSidecar(disk, diskUid, diskGen);
          sealed = true;
          const stamp = await fileStampOf(disk);
          const payload: MockMemorySnapshot = {
            version: 1,
            uid: diskUid,
            gen: diskGen,
            stamp,
            memoryMiB: spec.memoryMiB,
            diskMiB: spec.diskMiB,
            distro: spec.distro,
            network: spec.network,
            cpus: providerRef.cpus,
            ...(image !== undefined ? { image } : {}),
            memState: [...memState.entries()],
          };
          const bytes = Buffer.from(JSON.stringify(payload), "utf8");
          const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
          await writeFile(tmp, bytes, { mode: 0o600 });
          try {
            await rename(tmp, target);
          } catch (error) {
            await rm(tmp, { force: true }).catch(() => {});
            throw error;
          }
          await kill();
          return { bytes: bytes.byteLength, cpus: providerRef.cpus, diskUid, diskGen };
        },
      } : {}),
      async spawn(command: string, args: string[], spawnOptions: SpawnProcessOptions = {}): Promise<GuestProcess> {
        check();
        spawnOptions.signal?.throwIfAborted();
        if (!command || command.includes("\0") || args.some((a) => a.includes("\0"))) {
          throw new SpawnError("invalid");
        }
        if (spawnOptions.cwd !== undefined && (!spawnOptions.cwd || spawnOptions.cwd.includes("\0"))) {
          throw new SpawnError("invalid");
        }
        if (spawnOptions.env !== undefined) {
          for (const [k, v] of Object.entries(spawnOptions.env)) {
            if (!k || k.includes("\0") || k.includes("=") || typeof v !== "string" || v.includes("\0")) {
              throw new SpawnError("invalid");
            }
          }
        }
        if (activeProcesses.size + pendingSpawns >= MAX_GUEST_STDIO_SESSIONS) {
          throw new SpawnError("limit_exceeded");
        }
        if (!onSpawn) {
          throw new SpawnError("not_found");
        }
        pendingSpawns++;
        try {
          const proc = await onSpawn(command, args, spawnOptions, {
            checkAlive: check,
            lifetime: lifetime.signal,
            readFile: (path) => guest.readFile(path),
            writeFile: (path, content) => guest.writeFile(path, content),
          });
          if (lifetime.signal.aborted) {
            await proc.close().catch(() => {});
            check();
          }
          activeProcesses.add(proc);
          proc.onClose(() => {
            activeProcesses.delete(proc);
          });
          return proc;
        } finally {
          pendingSpawns = Math.max(0, pendingSpawns - 1);
        }
      },
      async stop() { await flush(); await kill(); },
      async sync(copy) { check(); await flush(); await copyFile(disk, copy); },
      async readFile(path) {
        check();
        const value = state.get(path);
        if (value === undefined) throw new Error("The file does not exist.");
        if (Buffer.byteLength(value, "base64") > guestFileLimit) throw new Error("The guest file exceeds 5 MiB.");
        return Buffer.from(value, "base64");
      },
      async writeFile(path, content) { check(); await markDiskWritten(); state.set(path, Buffer.from(content).toString("base64")); },
      async exportFile(path, target, { maxBytes }) {
        check();
        const value = state.get(path);
        if (value === undefined) throw new ExportError("unreadable");
        const bytes = Buffer.from(value, "base64");
        if (bytes.byteLength > maxBytes) throw new ExportError("too_large");
        await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
        return { bytes: bytes.byteLength };
      },
      async importFile(source, path, { signal }) {
        check();
        signal?.throwIfAborted();
        if (state.has(path)) throw new ImportError("exists");
        const bytes = await readFile(source);
        signal?.throwIfAborted();
        check();
        if (state.has(path)) throw new ImportError("exists");
        state.set(path, bytes.toString("base64"));
        await markDiskWritten();
        return { bytes: bytes.byteLength };
      },
      async exec(command, options) {
        const result: ExecResult = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        let remainingMs = options.timeoutMs ?? 60_000;
        const stopped = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
        for (const line of command.split(";")) {
          check();
          options.signal?.throwIfAborted();
          const [name, ...args] = line.trim().split(/\s+/);
          const arg = args.join(" ").replace(/^(['"])(.*)\1$/, "$2");
          if (!name) continue;
          result.exitCode = 0;
          if (name === "exit") { result.exitCode = Number(arg || 0); break; }
          if (name === "echo") {
            const redirect = arg.match(/^(.*?)\s+>\s*(.+)$/);
            if (arg.endsWith(" >&2")) result.stderr += arg.slice(0, -4) + "\n";
            else if (redirect) await guest.writeFile(redirect[2]!, redirect[1]! + "\n");
            else result.stdout += arg + "\n";
          } else if (name === "cat") {
            if (arg) result.stdout += Buffer.from(await this.readFile(arg)).toString();
            else result.stdout += options.input ?? "";
          } else if (name === "sleep") {
            const ms = Number(arg) * 1000;
            const elapsed = Math.min(ms, remainingMs);
            try { await delay(elapsed, undefined, { signal: stopped }); }
            catch (error) { check(); throw error; }
            remainingMs -= elapsed;
            check();
            if (remainingMs <= 0) { result.exitCode = null; result.timedOut = true; break; }
          } else if (name === "mem-set") {
            const eq = arg.indexOf("=");
            if (eq > 0) memState.set(arg.slice(0, eq), arg.slice(eq + 1));
          } else if (name === "mem-get") {
            const val = memState.get(arg);
            if (val === undefined) result.exitCode = 1;
            else result.stdout += val + "\n";
          } else if (name === "poweroff") { await this.stop(); check(); }
          else if (name === "false") result.exitCode = 1;
          else if (name !== "true" && name) { result.exitCode = 127; result.stderr += "Command not found.\n"; }
        }
        for (const key of ["stdout", "stderr"] as const) {
          const data = Buffer.from(result[key]);
          if (data.length > outputLimit) result[key] = data.subarray(0, outputLimit).toString() + truncated;
        }
        return result;
      },
    };
    return guest;
  }
}
