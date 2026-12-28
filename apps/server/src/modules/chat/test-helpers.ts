/** Shared fixtures for the chat module's tests. Not imported by the server. */
import { expect } from "vitest";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  Bot,
  ComputerSpec,
  keys,
  type BotCapabilities,
  type Computer,
  type ComputerCoordinator,
  type ComputerHandle,
  type ExecResult,
  type GuestProcess,
  type InstalledMcpServer,
  type InstalledSkill,
  type Message,
  type ObjectStore,
  type Provider,
  type SpawnProcessOptions,
  type Viewer,
  type WorkspaceEvent,
} from "@botyard/core";
import type { ServerModule } from "../../context.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { createChatModule, type ChatModule, type ChatOptions } from "./index.ts";

export const T0 = 1_760_000_000_000;

export interface Harness extends BotyardApp {
  chat: ChatModule;
  /** The app's clock; tests may move it. */
  clock: { time: number };
  events: WorkspaceEvent[];
  /** `viewer` acts as that person (default: the service admin). */
  call(method: string, path: string, body?: unknown, status?: number, viewer?: Viewer): Promise<any>;
  send(conversationId: string, text: string, extra?: Record<string, unknown>, viewer?: Viewer): Promise<Response>;
  messages(conversationId: string, viewer?: Viewer): Promise<Message[]>;
  /** Stores a user account and returns a viewer for it. */
  addUser(id: string, role?: Viewer["role"]): Promise<Viewer>;
  addBot(name: string, patch?: Partial<Bot>): Promise<Bot>;
  addProvider(provider: Partial<Provider> & Pick<Provider, "id" | "kind">, apiKey?: string): Promise<void>;
  /** Waits for background turns (group follow-ups, approval continuations). */
  idle(): Promise<void>;
}

/**
 * `shared`: another harness whose stores and clock this one uses, as a second
 * server process on the same database would.
 */
const noWait = (_ms: number, signal?: AbortSignal) =>
  signal?.aborted ? Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError")) : Promise.resolve();

export async function startHarness(options: ChatOptions = {}, env: Record<string, string> = {}, shared?: Harness, modules: ServerModule[] = []): Promise<Harness> {
  const chat = createChatModule({ demoDelayMs: 0, sleep: noWait, ...options });
  const clock = shared?.clock ?? { time: T0 };
  const app = await createTestApp({
    modules: [chat, ...modules], now: () => clock.time, testViewers: true,
    config: { env, ...(shared ? { hostId: "second-process" } : {}) },
    ...(shared ? { docs: shared.ctx.docs, objects: shared.ctx.objects } : {}),
  });
  const events: WorkspaceEvent[] = [];
  let sent = 0;
  app.ctx.events.subscribe((event) => events.push(event));
  const harness: Harness = {
    ...app,
    chat,
    clock,
    events,
    async call(method, path, body, status = 200, viewer) {
      const headers: Record<string, string> = viewer ? { [TEST_VIEWER_HEADER]: JSON.stringify(viewer) } : {};
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await app.app.request(`/api/${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const raw = await res.text();
      expect(res.status, raw).toBe(status);
      return raw ? JSON.parse(raw) : undefined;
    },
    send(conversationId, text, extra = {}, viewer) {
      return Promise.resolve(
        app.app.request("/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json", ...(viewer ? { [TEST_VIEWER_HEADER]: JSON.stringify(viewer) } : {}) },
          // A new id per message, as clients send them: the server takes a repeated id as a resend.
          body: JSON.stringify({ id: conversationId, message: { id: `client-msg-${++sent}`, role: "user", parts: [{ type: "text", text }] }, ...extra }),
        }),
      );
    },
    async messages(conversationId, viewer) {
      return (await harness.call("GET", `conversations/${conversationId}/messages?limit=200`, undefined, 200, viewer)).items;
    },
    async addUser(id, role = "member") {
      const now = clock.time;
      const viewer: Viewer = { userId: id, role, name: id, email: `${id}@example.test`, via: "session" };
      await app.ctx.docs.put(keys.workspace, keys.user(id), { id, email: viewer.email, name: id, role, disabled: false, createdAt: now, updatedAt: now });
      return viewer;
    },
    async addBot(name, patch = {}) {
      const now = clock.time;
      const bot = Bot.parse({
        id: `bot_${name.toLowerCase()}`,
        name,
        role: "",
        color: "#336699",
        glyph: "circle",
        routing: { primary: { provider: "prv_demo", model: "demo" } },
        computer: ComputerSpec.parse({ enabled: false }),
        createdAt: now,
        updatedAt: now,
        ...patch,
      });
      await app.ctx.docs.put(keys.workspace, keys.bot(bot.id), bot);
      return bot;
    },
    async addProvider(provider, apiKey) {
      const now = clock.time;
      await app.ctx.docs.put(keys.workspace, keys.provider(provider.id), {
        name: provider.id,
        headers: {},
        createdAt: now,
        updatedAt: now,
        ...provider,
        ...(apiKey ? { apiKeyEnc: app.ctx.secrets.encrypt(apiKey) } : {}),
      });
    },
    idle: () => chat.idle(),
  };
  if (!shared) await harness.addProvider({ id: "prv_demo", kind: "mock", name: "Demo" });
  return harness;
}

/** Parses an AI SDK UI message stream (SSE) into its chunks. */
export async function readChunks(res: Response): Promise<any[]> {
  expect(res.status, res.status === 200 ? "" : await res.clone().text()).toBe(200);
  expect(res.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
  const text = await res.text();
  const chunks: any[] = [];
  for (const block of text.split("\n\n")) {
    const line = block.trim();
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6);
    if (data === "[DONE]") continue;
    chunks.push(JSON.parse(data));
  }
  return chunks;
}

export function streamedText(chunks: any[]): string {
  return chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("");
}

export interface FakeComputer extends ComputerCoordinator {
  log: string[];
  heartbeats: number;
  leasesHeld: number;
  exec: (command: string) => Promise<ExecResult> | ExecResult;
  spawn?: (command: string, args: string[], options?: SpawnProcessOptions) => Promise<GuestProcess> | GuestProcess;
  files: Map<string, Uint8Array>;
  /** Where storeFile puts files. Set it to the test app's object store. */
  objects?: ObjectStore;
  acquireDelayMs: number;
  releaseDelayMs: number;
  execGate?: Promise<void>;
}

export function fakeCoordinator(): FakeComputer {
  const fake: FakeComputer = {
    log: [] as string[],
    heartbeats: 0,
    leasesHeld: 0,
    acquireDelayMs: 0,
    releaseDelayMs: 0,
    /** When set, every exec waits for it. */
    execGate: undefined as Promise<void> | undefined,
    files: new Map<string, Uint8Array>(),
    objects: undefined as ObjectStore | undefined,
    exec: (command: string): ExecResult => ({ stdout: `ran: ${command}\n`, stderr: "", exitCode: 0, timedOut: false }),
    spawn: undefined,
    async acquire(botId: string, options: { holder: string }): Promise<ComputerHandle> {
      fake.log.push(`acquire ${botId} ${options.holder}`);
      if (fake.acquireDelayMs) await new Promise((r) => setTimeout(r, fake.acquireDelayMs));
      fake.leasesHeld++;
      let released = false;
      return {
        computerId: `cmp_${botId}`,
        leaseId: `lease_${fake.log.length}`,
        exec: async (command) => {
          fake.log.push(`exec ${command}`);
          await fake.execGate;
          return fake.exec(command);
        },
        ...(fake.spawn
          ? {
              spawn: async (command, args, spawnOptions) => {
                fake.log.push(`spawn ${command} ${args.join(" ")}`.trim());
                return fake.spawn!(command, args, spawnOptions);
              },
            }
          : {}),
        writeFile: async (path, content) => {
          fake.files.set(path, Buffer.from(content));
        },
        readFile: async (path) => {
          const value = fake.files.get(path);
          if (value === undefined) throw new Error("The file does not exist.");
          return value;
        },
        storeFile: async (path, key, { maxBytes, contentType, metadata }) => {
          fake.log.push(`store ${path}`);
          const value = fake.files.get(path);
          if (value === undefined) throw new Error("Could not read the file. Choose a regular file that the computer's user can read.");
          if (value.byteLength > maxBytes) throw new Error("The file is larger than the limit for one shared file.");
          if (!fake.objects) throw new Error("The fake computer has no object store.");
          return fake.objects.put(key, value, { ifAbsent: true, ...(contentType ? { contentType } : {}), ...(metadata ? { metadata } : {}) });
        },
        heartbeat: async () => {
          fake.heartbeats++;
        },
        release: async () => {
          if (released) return;
          released = true;
          if (fake.releaseDelayMs) await new Promise((r) => setTimeout(r, fake.releaseDelayMs));
          fake.leasesHeld--;
          fake.log.push(`release ${botId}`);
        },
      };
    },
    list: async () => [],
    get: async () => null,
    getForBot: async () => null,
    start: async () => {
      throw new Error("not used");
    },
    stop: async () => {
      throw new Error("not used");
    },
    snapshot: async () => {
      throw new Error("not used");
    },
    update: async (computerId: string) => {
      fake.log.push(`update ${computerId} with ${fake.leasesHeld} leases held`);
      return { outcome: "updated" as const, computer: { id: computerId, image: "mock-alpine:2" } as Computer };
    },
    events: async () => [],
    getPolicy: async () => {
      throw new Error("not used");
    },
    setPolicy: async () => {
      throw new Error("not used");
    },
    tick: async () => {},
    shutdown: async () => {},
  };
  return fake as unknown as FakeComputer;
}

export function fakeCapabilities(skills: InstalledSkill[] = [], mcpServers: InstalledMcpServer[] = []): BotCapabilities {
  return { forBot: async () => ({ skills, mcpServers }) };
}

// --- Scripted models -------------------------------------------------------------


export type Step =
  | { text: string }
  | { tool: string; input: Record<string, unknown> }
  /** Several tool calls in one step. */
  | { tools: { tool: string; input: Record<string, unknown> }[] }
  /** Fails before any content. */
  | { fail: string }
  /** Streams some text, then fails. */
  | { partial: string; fail: string }
  /** Never produces a chunk. */
  | { hang: true };

const usage = (n: number) => ({
  inputTokens: { total: n, noCache: n, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: n, text: n, reasoning: undefined },
});

let callCounter = 0;

/**
 * A model that plays `steps` in order, one per model call (the last one repeats).
 * `step` may also be a function of the call's prompt.
 */
export function scripted(
  steps: Step[] | ((prompt: unknown[]) => Step),
  options: { delayMs?: number; providerMetadata?: Record<string, any>; /** Runs before each model call answers; `call` counts from 0. */ before?: (call: number) => Promise<void> } = {},
): MockLanguageModelV4 {
  let index = 0;
  let calls = 0;
  return new MockLanguageModelV4({
    doStream: async (call) => {
      await options.before?.(calls++);
      const step = typeof steps === "function" ? steps(call.prompt) : steps[Math.min(index++, steps.length - 1)]!;
      const finish = (reason: "stop" | "tool-calls") => ({
        type: "finish" as const,
        finishReason: { unified: reason, raw: reason },
        usage: usage(5),
        ...(options.providerMetadata ? { providerMetadata: options.providerMetadata } : {}),
      });
      if ("hang" in step) return { stream: new ReadableStream({ start() {} }) };
      if ("fail" in step && !("partial" in step)) throw Object.assign(new Error(step.fail), { statusCode: 500 });
      let chunks: any[];
      if ("partial" in step) {
        chunks = [
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: step.partial },
          { type: "error", error: new Error(step.fail) },
        ];
      } else if ("tool" in step || "tools" in step) {
        const wanted = "tools" in step ? step.tools : [step];
        chunks = [...wanted.map((one) => ({ type: "tool-call", toolCallId: `call_${++callCounter}`, toolName: one.tool, input: JSON.stringify(one.input) })), finish("tool-calls")];
      } else {
        chunks = [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: step.text }, { type: "text-end", id: "t" }, finish("stop")];
      }
      return { stream: simulateReadableStream({ chunks, chunkDelayInMs: options.delayMs ?? 0, initialDelayInMs: 0 }) };
    },
  });
}

/** The time stamp that leads every message from a person or from Botyard in a model prompt. */
export const STAMP = /^\[[A-Z][a-z]{2} \d{4}-\d\d-\d\d \d\d:\d\d UTC\]$/;

/** Text of the last user turn in a model prompt, without its time stamp. */
export function lastUserText(prompt: unknown[]): string {
  const users = (prompt as { role: string; content: unknown }[]).filter((m) => m.role === "user");
  const last = users[users.length - 1];
  if (!last || !Array.isArray(last.content)) return "";
  return last.content.map((p: any) => p.text ?? "").filter((text: string) => !STAMP.test(text)).join("");
}

/**
 * A scripted model whose calls each wait until the test lets them answer, so a
 * test can act while a step is under way. `reached(n)` resolves when call `n`
 * has started; `open(n)` lets it answer; `openAll()` stops holding calls.
 */
export function gated(steps: Step[] | ((prompt: unknown[]) => Step)) {
  type Slot = { promise: Promise<void>; resolve: () => void };
  const started: Slot[] = [];
  const gates: Slot[] = [];
  let free = false;
  const slot = (list: Slot[], n: number): Slot => {
    if (!list[n]) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => (resolve = done));
      list[n] = { promise, resolve };
    }
    return list[n]!;
  };
  const model = scripted(steps, {
    before: async (call) => {
      slot(started, call).resolve();
      if (!free) await slot(gates, call).promise;
    },
  });
  return {
    model,
    reached: (call: number) => slot(started, call).promise,
    open: (call: number) => slot(gates, call).resolve(),
    openAll: () => {
      free = true;
      for (const gate of gates) gate?.resolve();
    },
  };
}

export const lastRole = (prompt: unknown[]) => (prompt as { role: string }[])[prompt.length - 1]?.role;
