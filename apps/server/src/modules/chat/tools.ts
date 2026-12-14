import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SecretKeyring } from "../../lib/secrets.ts";
import { asSchema, tool, type ToolSet } from "ai";
import { createMCPClient, MCPClientError, type MCPClient, type MCPClientConfig } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { z } from "zod";
import { canonicalJson, computerIdForBot, CoordinatorError, differentCreators, keys, mayMessage, SpawnError, type Bot, type ComputerCoordinator, type ComputerHandle, type ComputerUpdate, type InstalledMcpServer, type InstalledSkill } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { REVISION_KEY } from "../marketplace/authored.ts";
import { McpServerBackingOff, toolServerFetch, type CachedMcpClient, type CachedToolList, type McpClientCache, type McpClientLease } from "../marketplace/toolservers.ts";
import { GuestStdioMCPTransport } from "./guest-mcp-transport.ts";

/** A bot asking a bot asking a bot is the deepest chain allowed. */
export const MAX_CHAIN_DEPTH = 3;
const OUTPUT_CHARS = 8_000;
const FILE_CHARS = 20_000;
/** The longest an MCP server may take to start (or connect) and list its tools. */
const MCP_CONNECT_TIMEOUT_MS = 10_000;
/** How long a turn waits for a remote MCP server before answering without its tools; the connection itself carries on, for later turns. */
const MCP_TURN_CONNECT_MS = 5_000;
/** How often a turn reads the marketplace revision, so MCP state an install change in another process made stale is dropped. */
const MCP_REVISION_CHECK_MS = 2_000;

/** A tool failure whose text (what the model and the user see) is just the sentence, without an "Error:" prefix. */
export class ToolError extends Error {
  override toString(): string {
    return this.message;
  }
}

/** Makes every tool report failures as plain sentences. */
export function withPlainErrors(tools: ToolSet): ToolSet {
  const wrapped: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    const execute = definition.execute;
    if (!execute) {
      wrapped[name] = definition;
      continue;
    }
    wrapped[name] = {
      ...definition,
      execute: async (input: unknown, options: Parameters<typeof execute>[1]) => {
        try {
          return await execute(input as never, options);
        } catch (error) {
          if (error instanceof ToolError || (error as { name?: string })?.name === "AbortError") throw error;
          const message = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error);
          throw new ToolError(message || `The ${name} tool failed.`, { cause: error });
        }
      },
    } as ToolSet[string];
  }
  return wrapped;
}

/** Keeps the start and the end of a long output, which is where errors and summaries usually are. */
export function cap(text: string, max = OUTPUT_CHARS): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const head = Math.floor(max / 4);
  const tail = max - head;
  return { text: `${text.slice(0, head)}\n…[${text.length - max} characters cut]…\n${text.slice(-tail)}`, truncated: true };
}

/** The coordinator no longer has the computer behind a lease: it stopped, restarted or moved. */
export function leaseLost(error: unknown): boolean {
  return error instanceof CoordinatorError && (error.code === "not_running" || error.code === "not_found");
}

const isAbort = (error: unknown) => (error as { name?: string })?.name === "AbortError";

/** Resolves like `promise`, or rejects as soon as `signal` aborts (the promise itself carries on). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

export const LOST_DURING_EXEC =
  "The computer restarted or this turn lost its hold on it while this command ran, so it is not known whether the command finished or what it changed. " +
  "Check its effects before running it again; the next computer call starts over.";

/**
 * One computer lease per turn, taken on first use, renewed while the turn runs,
 * and given back when the turn ends. A lease the coordinator reports as lost (a
 * failed heartbeat, or a call answered with "not running") is dropped at once,
 * so the next call takes a new one instead of failing on the dead handle.
 */
export class LeaseManager {
  private handle?: Promise<ComputerHandle>;
  /** The handle `handle` resolved to, once it has. */
  private current?: ComputerHandle;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private inFlight = 0;
  private idleWaiters: (() => void)[] = [];
  private updating?: Promise<void>;
  /** Incremented whenever the lease is invalidated or given back (e.g. for `computer_update`). */
  private generation = 0;
  /** The give-backs started so far, in order: a release waits for one an update began. */
  private givingBack: Promise<void> = Promise.resolve();
  private readonly ctx: AppContext;
  private readonly coordinator: ComputerCoordinator;
  private readonly botId: string;
  private readonly holder: string;
  private readonly heartbeatMs: number;
  private readonly holderLabel: string | undefined;

  constructor(ctx: AppContext, coordinator: ComputerCoordinator, botId: string, holder: string, heartbeatMs: number, options: { holderLabel?: string } = {}) {
    this.ctx = ctx;
    this.coordinator = coordinator;
    this.botId = botId;
    this.holder = holder;
    this.heartbeatMs = heartbeatMs;
    this.holderLabel = options.holderLabel;
  }

  get(): Promise<ComputerHandle> {
    if (this.closed) return Promise.reject(new Error("This turn has ended, so the computer is no longer available to it."));
    if (!this.handle) {
      const pending = this.coordinator.acquire(this.botId, {
        holder: this.holder,
        ...(this.holderLabel ? { holderLabel: this.holderLabel } : {}),
      }).then(
        async (handle) => {
          if (this.closed || this.handle !== pending) {
            await handle.release().catch((error) => this.ctx.log("chat", "computer lease release failed", { botId: this.botId, error: String(error) }));
            throw new Error(this.closed ? "The turn ended while waiting for its computer." : "The computer was released while waiting for it.");
          }
          this.current = handle;
          clearInterval(this.timer);
          this.timer = setInterval(() => {
            handle.heartbeat().catch((error) => {
              this.ctx.log("chat", "computer lease heartbeat failed", { botId: this.botId, error: String(error) });
              // The coordinator says the lease is gone: renewing it is pointless, and the next call should acquire afresh.
              if (error instanceof CoordinatorError) this.invalidate(handle);
            });
          }, this.heartbeatMs);
          this.timer.unref?.();
          return handle;
        },
        (error) => {
          if (this.handle === pending) this.handle = undefined; // a later tool call may try again
          throw error;
        },
      );
      this.handle = pending;
    }
    return this.handle;
  }

  /** Monotonic generation incremented when the lease is invalidated or given back (e.g. during `update()`). */
  get leaseGeneration(): number {
    return this.generation;
  }

  /** Forgets `handle` if it is still the turn's lease: its heartbeat stops and the next call acquires afresh. */
  invalidate(handle: ComputerHandle): void {
    if (this.current !== handle) return;
    this.generation++;
    clearInterval(this.timer);
    this.timer = undefined;
    this.current = undefined;
    this.handle = undefined;
    // Usually already gone with the computer; giving it back is only so a live one is not left held.
    handle.release().catch((error) => this.ctx.log("chat", "lost computer lease release failed", { botId: this.botId, error: String(error) }));
  }

  /** Tracks an async operation (e.g. a guest MCP tool call) so `update()` waits for it to finish before releasing the lease. */
  async trackInFlight<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    while (this.updating) await untilAborted(this.updating, signal);
    if (this.closed) throw new Error("This turn has ended, so the computer is no longer available to it.");
    this.inFlight++;
    try {
      return await fn();
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) {
        const waiters = this.idleWaiters.splice(0);
        for (const wake of waiters) wake();
      }
    }
  }

  /**
   * Runs `fn` on the turn's computer under the turn's lease so an update cannot restart the computer
   * mid-call. When the lease turns out to be lost, it is dropped; with `retryOnLost` (for calls that
   * are safe to repeat) `fn` runs once more on a fresh lease, otherwise the call fails with
   * `LOST_DURING_EXEC`, since its side effects may have happened.
   */
  async withComputer<T>(fn: (computer: ComputerHandle) => Promise<T>, options: { retryOnLost?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    const { signal } = options;
    while (this.updating) await untilAborted(this.updating, signal);
    if (this.closed) throw new Error("This turn has ended, so the computer is no longer available to it.");
    this.inFlight++;
    try {
      const computer = await untilAborted(this.get(), signal);
      try {
        return await fn(computer);
      } catch (error) {
        if (!leaseLost(error) || isAbort(error) || signal?.aborted) throw error;
        this.invalidate(computer);
        if (!options.retryOnLost) throw new ToolError(LOST_DURING_EXEC, { cause: error });
        this.ctx.log("chat", "computer lease lost; retrying on a new lease", { botId: this.botId });
        return await fn(await untilAborted(this.get(), signal));
      }
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) {
        const waiters = this.idleWaiters.splice(0);
        for (const wake of waiters) wake();
      }
    }
  }

  /** Runs a tool operation under the turn's lease so an update cannot restart the computer mid-call. */
  run<T>(fn: (handle: ComputerHandle) => Promise<T>): Promise<T> {
    return this.withComputer(fn);
  }

  async release(): Promise<void> {
    this.closed = true;
    // An update waiting for calls to finish gives up now; the turn is over.
    for (const wake of this.idleWaiters.splice(0)) wake();
    await this.giveBack();
  }

  /** Gives the current lease back. A later tool call in the turn takes a new one. */
  private giveBack(): Promise<void> {
    const pending = this.handle;
    if (pending || this.current) this.generation++;
    this.handle = undefined;
    this.current = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    this.givingBack = this.givingBack.then(async () => {
      const handle = await pending?.catch(() => null);
      clearInterval(this.timer);
      this.timer = undefined;
      if (handle) {
        await handle.release().catch((error) => this.ctx.log("chat", "computer lease release failed", { botId: this.botId, error: String(error) }));
      }
    });
    return this.givingBack;
  }

  private waitIdle(): Promise<void> {
    if (this.inFlight === 0 || this.closed) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Restarts the bot's computer onto the newest base image. This turn's own lease would keep it from restarting, so it is given back first. */
  async update(): Promise<ComputerUpdate> {
    if (this.closed) throw new Error("This turn has ended, so the computer is no longer available to it.");
    if (!this.coordinator.update) throw new Error("This server cannot update computers.");
    const previous = this.updating;
    let done!: () => void;
    const current = new Promise<void>((resolve) => { done = resolve; });
    this.updating = current;
    try {
      if (previous) await previous;
      await this.waitIdle();
      if (this.closed) throw new Error("This turn has ended, so the computer is no longer available to it.");
      await this.giveBack();
      if (this.closed) throw new Error("This turn has ended, so the computer is no longer available to it.");
      return await this.coordinator.update(computerIdForBot(this.botId));
    } finally {
      if (this.updating === current) this.updating = undefined;
      done();
    }
  }
}

export function computerTools(lease: LeaseManager, options: { containsCredential?: (value: unknown) => boolean } = {}): ToolSet {
  const containsCredential = options.containsCredential;
  return {
    computer_exec: tool({
      description: "Run a shell command (sh -lc) on your Linux computer and get its exit code and output.",
      inputSchema: z.object({
        command: z.string().min(1).describe("The shell command to run."),
        cwd: z.string().optional().describe("Working directory."),
        timeoutMs: z.number().int().min(1_000).max(600_000).optional().describe("Default 60000."),
      }),
      execute: async ({ command, cwd, timeoutMs }, { abortSignal }) => {
        // A command may have run before the lease was lost: never repeat it unasked.
        let result;
        try {
          result = await lease.withComputer(
            (computer) => computer.exec(command, { ...(cwd ? { cwd } : {}), timeoutMs: timeoutMs ?? 60_000, ...(abortSignal ? { signal: abortSignal } : {}) }),
            { ...(abortSignal ? { signal: abortSignal } : {}) },
          );
        } catch (error) {
          if (containsCredential?.(String(error))) {
            throw new ToolError("The command diagnostic contained a stored credential and was withheld.");
          }
          throw error;
        }
        if (containsCredential?.(result.stdout) || containsCredential?.(result.stderr)) {
          throw new ToolError("The command output contained a stored credential and was withheld.");
        }
        const stdout = cap(result.stdout);
        const stderr = cap(result.stderr, OUTPUT_CHARS / 2);
        return { exitCode: result.exitCode, stdout: stdout.text, stderr: stderr.text, timedOut: result.timedOut, truncated: stdout.truncated || stderr.truncated };
      },
    }),
    computer_write_file: tool({
      description: "Write a text file on your computer, replacing it if it exists.",
      inputSchema: z.object({ path: z.string().min(1), content: z.string().max(1_000_000) }),
      execute: async ({ path, content }, { abortSignal }) => {
        // Writing the whole file again leaves the same result, so a lost lease is retried.
        await lease.withComputer((computer) => computer.writeFile(path, content, abortSignal ? { signal: abortSignal } : {}), {
          retryOnLost: true,
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
        return { ok: true as const, path, bytes: Buffer.byteLength(content) };
      },
    }),
    computer_update: tool({
      description: "Restart your computer onto the newest base image when the server has a newer one than it is running. Its files and the packages you installed are kept; programs running on it stop. It does nothing when the computer is already up to date, and fails while another conversation is using the computer.",
      inputSchema: z.object({}),
      execute: async () => {
        const { outcome, computer } = await lease.update();
        const message = outcome === "updated" ? "The computer restarted onto the newest base image."
          : outcome === "current" ? "The computer already runs the newest base image."
          : "The computer is off. It starts on the newest base image when it is next used.";
        return { outcome, message, ...(computer.image ? { image: computer.image } : {}) };
      },
    }),
    computer_read_file: tool({
      description: "Read a text file from your computer.",
      inputSchema: z.object({ path: z.string().min(1) }),
      execute: async ({ path }, { abortSignal }) => {
        const bytes = await lease.withComputer((computer) => computer.readFile(path, abortSignal ? { signal: abortSignal } : {}), {
          retryOnLost: true,
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
        if (bytes.includes(0)) return { path, content: `(binary file, ${bytes.byteLength} bytes)`, bytes: bytes.byteLength, truncated: false };
        const decoded = new TextDecoder().decode(bytes);
        if (containsCredential?.(decoded)) {
          throw new ToolError("The file contained a stored credential and was withheld.");
        }
        const content = cap(decoded, FILE_CHARS);
        return { path, content: content.text, bytes: bytes.byteLength, truncated: content.truncated };
      },
    }),
  };
}

export interface MessageBotResult {
  botId: string;
  botName: string;
  conversationId: string;
  reply: string;
}

export function messageBotTool(options: {
  bot: Bot;
  allBots: Bot[];
  chain: string[];
  send: (target: Bot, message: string, signal: AbortSignal | undefined) => Promise<MessageBotResult>;
}): ToolSet {
  const { bot, allBots, chain } = options;
  return {
    message_bot: tool({
      description: "Send a message to another bot and wait for its reply.",
      inputSchema: z.object({
        bot: z.string().min(1).describe("The other bot's name or id."),
        message: z.string().min(1).max(20_000),
      }),
      execute: async ({ bot: name, message }, { abortSignal }) => {
        const target = findBotRef(allBots, name);
        if (!target) throw new Error(`There is no bot called "${name}".`);
        if (target.id === bot.id) throw new Error("You cannot message yourself.");
        if (!mayMessage(bot, target)) throw new Error(notAllowedToMessage(bot, target));
        if (chain.includes(target.id)) {
          throw new Error(`${target.name} is already working on a request earlier in this chain of messages, so it cannot be asked again until that finishes.`);
        }
        if (chain.length >= MAX_CHAIN_DEPTH) throw new Error(`Bots can pass a request along at most ${MAX_CHAIN_DEPTH} levels deep. Answer with what you have.`);
        return options.send(target, message, abortSignal);
      },
    }),
  };
}

/** The bot a message_bot call addresses, by id or (case-insensitive, optional @) name. */
export function findBotRef<B extends { id: string; name: string }>(bots: readonly B[], ref: string): B | undefined {
  const wanted = ref.replace(/^@/, "").trim().toLowerCase();
  return bots.find((b) => b.id === ref || b.name.toLowerCase() === wanted);
}

export function messageableBots(bot: Bot, allBots: Bot[]): Bot[] {
  return allBots.filter((other) => mayMessage(bot, other));
}

/** Why `bot` may not message `target`, for the person or the model. */
export function notAllowedToMessage(bot: Bot, target: Bot): string {
  if (target.archived) return `${target.name} is archived and can't answer messages.`;
  if (bot.archived) return `${bot.name} is archived and can't send messages.`;
  if (!differentCreators(bot, target)) return `${bot.name} is not allowed to message ${target.name}.`;
  const mine = (bot.connectedBots ?? []).includes(target.id);
  const theirs = (target.connectedBots ?? []).includes(bot.id);
  if (mine && !theirs) return `${target.name} has a different creator, who has not agreed to it talking with ${bot.name} (or has stopped it).`;
  return `${target.name} has a different creator. ${bot.name} can talk with it only while both creators have connected the two bots in their details.`;
}

function findSkill(skills: InstalledSkill[], name: string): InstalledSkill {
  const wanted = name.trim().toLowerCase();
  const byId = skills.find(s => s.itemId === name.trim());
  if (byId) return byId;
  const matches = skills.filter(s => s.name.toLowerCase() === wanted);
  if (matches.length > 1) throw new Error(`Several skills are called "${name}". Choose one by its item ID: ${matches.map(s => s.itemId).join(", ")}.`);
  const skill = matches[0];
  if (!skill) throw new Error(`There is no skill called "${name}". Installed skills: ${skills.map((s) => s.name).join(", ")}.`);
  return skill;
}

export function skillTools(skills: InstalledSkill[]): ToolSet {
  return {
    load_skill: tool({
      description: "Load a skill's instructions. Do this before using a skill.",
      inputSchema: z.object({ name: z.string().min(1).describe("The skill's item ID or unique name.") }),
      execute: async ({ name }) => {
        const skill = findSkill(skills, name);
        return { name: skill.name, instructions: cap(skill.instructions, FILE_CHARS).text, files: Object.keys(skill.files) };
      },
    }),
    read_skill_file: tool({
      description: "Read one of a skill's other files.",
      inputSchema: z.object({ skill: z.string().min(1), path: z.string().min(1) }),
      execute: async ({ skill: name, path }) => {
        const skill = findSkill(skills, name);
        const content = skill.files[path];
        if (content === undefined) throw new Error(`The ${skill.name} skill has no file "${path}". Its files: ${Object.keys(skill.files).join(", ") || "none"}.`);
        return { path, content: cap(content, FILE_CHARS).text };
      },
    }),
  };
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "server";

const CREDENTIAL_FIELD = /authorization|cookie|password|secret|token|api[-_]?key/i;

/**
 * The regular expressions (as sources) that find a server's install secrets (from `server.secretValues`,
 * covering any secret name such as `DATABASE_URL` or `DSN`) or conventional auth headers/environment
 * variables in JSON text.
 */
function credentialPatterns(server: InstalledMcpServer): string[] {
  const spec = server.spec;
  const fields = spec.transport === "http" ? spec.headers : spec.env;
  const conventional = Object.entries(fields)
    .filter(([name]) => CREDENTIAL_FIELD.test(name))
    .map(([, value]) => value);
  const rawValues = new Set([...(server.secretValues ?? []), ...conventional].filter(Boolean));
  return [...rawValues]
    .flatMap((value) => [value, value.replace(/^(?:Basic|Bearer)\s+/i, "")])
    .filter(Boolean)
    .map((value) => {
      const literal = JSON.stringify(value).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return value.length < 4 ? `(?<![a-zA-Z0-9_])${literal}(?![a-zA-Z0-9_])` : literal;
    });
}

/** What JSON.stringify escapes in a string: quotes, backslashes, control characters and lone surrogates. */
const JSON_ESCAPED = /["\\\u0000-\u001f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** One scan of the value's JSON text for any of the patterns. */
function credentialMatcher(sources: readonly string[]): (value: unknown) => boolean {
  const unique = [...new Set(sources)];
  if (!unique.length) return () => false;
  const pattern = new RegExp(unique.map((source) => `(?:${source})`).join("|"));
  return (value) => {
    // A string with nothing to escape has the JSON text `"<string>"`, and no pattern can match a quote
    // without a backslash before it, so the string itself matches exactly where its JSON text would.
    if (typeof value === "string" && !JSON_ESCAPED.test(value)) return pattern.test(value);
    return pattern.test(JSON.stringify(value) ?? "");
  };
}

/** Suppress diagnostics that echo the server's install secrets or conventional auth headers/environment variables. */
function credentialCheck(server: InstalledMcpServer): (value: unknown) => boolean {
  return credentialMatcher(credentialPatterns(server));
}

/** Combined credential detector across all MCP servers installed on a bot (used for computer_* defense-in-depth). */
export function credentialCheckForServers(servers: readonly InstalledMcpServer[]): (value: unknown) => boolean {
  return credentialMatcher(servers.flatMap(credentialPatterns));
}

/** The process's shared cache of remote MCP clients, registered by the chat module so every turn on `ctx` reuses it. */
const mcpCaches = new WeakMap<AppContext, McpClientCache>();

export function registerMcpClientCache(ctx: AppContext, cache: McpClientCache): void {
  mcpCaches.set(ctx, cache);
}

/** The marketplace revision as last read for `ctx`, read again at most every MCP_REVISION_CHECK_MS. */
const revisions = new WeakMap<AppContext, { at: number; value: Promise<string> }>();

function marketplaceRevision(ctx: AppContext): Promise<string> {
  const now = ctx.now();
  const cached = revisions.get(ctx);
  if (cached && now >= cached.at && now - cached.at < MCP_REVISION_CHECK_MS) return cached.value;
  const value = ctx.docs.get(keys.workspace, REVISION_KEY).then((doc) => (doc ? String(doc.version) : "none"));
  const entry = { at: now, value };
  revisions.set(ctx, entry);
  value.catch(() => {
    if (revisions.get(ctx) === entry) revisions.delete(ctx);
  });
  return value;
}

/** Lists every page of a server's tools; `signal` cancels the requests themselves. */
async function listAllTools(client: MCPClient, signal: AbortSignal): Promise<ToolSet> {
  let page = await client.listTools({ options: { signal } });
  const tools = [...page.tools];
  while (page.nextCursor != null) {
    page = await client.listTools({ params: { cursor: page.nextCursor }, options: { signal } });
    tools.push(...page.tools);
  }
  return client.toolsFromDefinitions({ ...page, tools }) as ToolSet;
}

/** Connects a client whose initialization `signal` cancels; one that connects after all is closed. */
async function openClient(config: Pick<MCPClientConfig, "name" | "transport" | "protocolVersionDiscovery">, signal: AbortSignal): Promise<MCPClient> {
  const connecting = createMCPClient({ ...config, initializationOptions: { signal } });
  try {
    return await untilAborted(connecting, signal);
  } catch (error) {
    void connecting.then((late) => late.close()).catch(() => {});
    throw error;
  }
}

/** Opens a remote MCP client whose connection and tool listing must finish within `timeoutMs`; the deadline cancels the requests. */
async function openSharedClient(transport: MCPClientConfig["transport"], timeoutMs: number): Promise<CachedMcpClient> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const client = await openClient({ name: "botyard", transport }, deadline);
  // The cache lists the tools once, right after connecting; it closes the client if that fails.
  return { tools: () => listAllTools(client, deadline), close: () => client.close() };
}

/**
 * Whether a failed MCP request leaves its client unusable: anything but a JSON-RPC error the server answered
 * over a working session (an expired session's HTTP 404, a network failure, a closed client).
 */
function brokenSession(error: unknown): boolean {
  if (!MCPClientError.isInstance(error)) return true;
  return error.code === undefined || (error.statusCode !== undefined && error.statusCode >= 400);
}

/** Where a stdio server's tool list is cached: per bot (`scope`), item, command and environment (which holds its secrets). */
function stdioListKey(scope: string | undefined, server: InstalledMcpServer): string {
  const spec = server.spec;
  if (spec.transport !== "stdio") throw new Error("Only stdio servers have a listed-tools key.");
  const env = Object.entries(spec.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(["stdio", scope ?? "", server.itemId, spec.runsOn, spec.command, spec.args, env])).digest("hex");
}

export interface McpConnection {
  tools: ToolSet;
  bindings: Map<string, string>;
  verifyBinding?: (toolName: string, storedBinding: string) => boolean;
  notes: string[];
  close(): Promise<void>;
}

/** Strips newlines and control characters and caps length before interpolating item/command names into notes. */
function sanitizeNoteToken(text: string, maxLen = 80): string {
  const cleaned = text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function missingCommandNote(serverName: string, command: string): string {
  const safeName = sanitizeNoteToken(serverName);
  const safeCommand = sanitizeNoteToken(command);
  if (command === "uvx" || command === "uv") {
    return `The ${safeName} tools are not available: \`${safeCommand}\` is not installed on the bot's computer. Install uv (which provides uvx) on the computer to use it.`;
  }
  if (command === "npx" || command === "node") {
    return `The ${safeName} tools are not available: \`${safeCommand}\` is not installed on the bot's computer. Install Node.js (with npx) on the computer to use it.`;
  }
  return `The ${safeName} tools are not available: \`${safeCommand}\` was not found on the bot's computer.`;
}

function stderrIndicatesMissingExecutable(stderr: string, command: string): boolean {
  if (!stderr || !command) return false;
  const escaped = escapeRegex(command);
  // Require executable-specific exec failure rather than generic dependency/network "404 Not Found" messages.
  return new RegExp(`(?:^|[\\r\\n/:])(?:${escaped}:\\s*(?:not found|no such file or directory)|can't execute ['"]?${escaped}['"]?|execvp.*${escaped})`, "i").test(stderr);
}

function computerMcpFailureNote(
  server: InstalledMcpServer,
  error: unknown,
  transport: GuestStdioMCPTransport | undefined,
  timedOut: boolean,
): string {
  const safeName = sanitizeNoteToken(server.name);
  const command = server.spec.transport === "stdio" ? server.spec.command : "";
  const safeCommand = sanitizeNoteToken(command);
  if (error instanceof SpawnError) {
    switch (error.reason) {
      case "not_found":
        return missingCommandNote(server.name, command);
      case "permission_denied":
        return `The ${safeName} tools are not available: \`${safeCommand}\` is not executable on the bot's computer.`;
      case "limit_exceeded":
        return `The ${safeName} tools are not available right now: too many processes are already running on the bot's computer.`;
      case "invalid":
        return `The ${safeName} tools are not available: the server command configuration is invalid.`;
    }
  }
  if (
    transport?.exitReason === "exit:127"
    || stderrIndicatesMissingExecutable(transport?.stderrText() ?? "", command)
  ) {
    return missingCommandNote(server.name, command);
  }
  if (timedOut) {
    return `The ${safeName} tools are not available right now: the server took too long to start inside the bot's computer.`;
  }
  return `The ${safeName} tools are not available right now: the server could not be reached.`;
}

const MCP_BINDING_PURPOSE = "mcp-tool-binding";

async function toolBindingPayload(
  server: InstalledMcpServer,
  name: string,
  definition: ToolSet[string],
): Promise<string> {
  const spec = server.spec;
  const schema = await asSchema(definition.inputSchema).jsonSchema;
  const schemaSha256 = createHash("sha256").update(canonicalJson(schema)).digest("hex");
  // Keep the endpoint, command and expanded credentials out of the stored approval,
  // and bind the tool's inputSchema digest and description so silent drift invalidates approval.
  const target = spec.transport === "http"
    ? [spec.url, Object.entries(spec.headers).sort()]
    : [spec.runsOn, spec.command, spec.args, Object.entries(spec.env).sort()];
  return JSON.stringify([server.itemId, name, target, schemaSha256, definition.description ?? ""]);
}

function signToolBinding(secrets: SecretKeyring, payload: string): string {
  return secrets.sign(MCP_BINDING_PURPOSE, payload);
}

function verifyToolBinding(secrets: SecretKeyring, payload: string, storedBinding: string): boolean {
  return secrets.verify(MCP_BINDING_PURPOSE, payload, storedBinding, {
    legacyVerify: (rawKey) => {
      const expected = Buffer.from(createHmac("sha256", rawKey).update(payload).digest("hex"), "utf8");
      const given = Buffer.from(storedBinding, "utf8");
      return given.length === expected.length && timingSafeEqual(given, expected);
    },
  });
}

/** A server's tools without their `execute` (bound to the client that listed them), with each tool's binding payload. */
async function toolList(server: InstalledMcpServer, serverTools: ToolSet): Promise<CachedToolList> {
  const entries = await Promise.all(
    Object.entries(serverTools).map(async ([name, definition]) => {
      const { execute: _execute, ...rest } = definition;
      return [name, rest as ToolSet[string], await toolBindingPayload(server, name, definition)] as const;
    }),
  );
  return {
    tools: Object.freeze(Object.fromEntries(entries.map(([name, definition]) => [name, definition]))),
    payloads: new Map(entries.map(([name, , payload]) => [name, payload])),
  };
}

/** A started stdio server: its client and live tools, and for one inside the bot's computer, the lease it runs under. */
interface StdioSession {
  client: MCPClient;
  tools: ToolSet;
  computer?: { handle: ComputerHandle; generation: number; transport: GuestStdioMCPTransport };
}

/**
 * Connects the bot's MCP servers for one turn. A server that cannot be reached
 * is skipped with a note for the model; it never fails the turn.
 *
 * Remote (HTTP) servers go through the MCP client cache when there is one (`options.cache`, else the one the
 * chat module registered for `ctx`): turns with the same server, endpoint, headers and `scope` share one client
 * and its tool list, and a turn only gives its lease back when it ends. A server that failed to connect is left
 * alone for a while (see `McpClientCache`), and a turn waits at most MCP_TURN_CONNECT_MS for one.
 *
 * Stdio servers (host, or inside the bot's leased computer) are started when one of their tools is called,
 * and closed when the turn ends. Their tool lists are cached per `scope`, item, command and environment, so
 * only the first turn (after an install change, or once the list expired) starts the server, or the bot's
 * computer, just to list them; a server started later must list the same tools, or the call is refused.
 */
export async function connectMcp(
  ctx: AppContext,
  servers: InstalledMcpServer[],
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    cache?: McpClientCache | null;
    scope?: string;
    computer?: LeaseManager;
    computerDisabledReason?: string;
    connectTimeoutMs?: number;
  },
): Promise<McpConnection> {
  const tools: ToolSet = {};
  const notes: string[] = [];
  const clients = new Set<MCPClient>();
  const leases: McpClientLease[] = [];
  // `null` opts out of caching; left out, the chat module's cache for `ctx` is used when there is one.
  const cache = options.cache === null ? undefined : (options.cache ?? mcpCaches.get(ctx));
  const bindings = new Map<string, string>();
  const bindingPayloads = new Map<string, string>();
  const collisions = new Set<string>();
  const allowHost = ctx.config.env.BOTYARD_ALLOW_HOST_MCP === "1";
  const startTimeoutMs = options.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
  const turnWaitMs = options.connectTimeoutMs ?? MCP_TURN_CONNECT_MS;
  // Remote tool servers are reached from the server's network: each request goes to the address that was checked.
  const remoteFetch = options.fetch ?? toolServerFetch({ allow: ctx.config.env.BOTYARD_MCP_ALLOW });

  if (cache && servers.length) {
    try {
      cache.observeRevision(await marketplaceRevision(ctx));
    } catch (error) {
      ctx.log("chat", "could not read the marketplace revision", { error: String(error) });
    }
  }

  /** Adds a server's tools under their namespaced names; `expected` collects the payload of each tool added. */
  const register = (
    server: InstalledMcpServer,
    containsCredential: (value: unknown) => boolean,
    listed: Iterable<readonly [string, ToolSet[string], string]>,
    wrap: (name: string, toolName: string, definition: ToolSet[string]) => NonNullable<ToolSet[string]["execute"]>,
    expected?: Map<string, string>,
  ) => {
    const prefix = `mcp_${slug(server.name)}__`;
    for (const [name, definition, payload] of listed) {
      if (containsCredential([name, definition])) continue;
      const toolName = `${prefix}${name.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
      if (collisions.has(toolName)) continue;
      if (bindings.has(toolName)) {
        collisions.add(toolName);
        bindings.delete(toolName);
        bindingPayloads.delete(toolName);
        delete tools[toolName];
        notes.push(`The tool ${toolName} is unavailable because multiple installed tools use that name.`);
        continue;
      }
      bindings.set(toolName, signToolBinding(ctx.secrets, payload));
      bindingPayloads.set(toolName, payload);
      expected?.set(name, payload);
      tools[toolName] = { ...definition, execute: wrap(name, toolName, definition) } as ToolSet[string];
    }
  };

  await Promise.all(
    servers.map(async (server) => {
      const spec = server.spec;
      const safeName = sanitizeNoteToken(server.name);
      const isComputerStdio = spec.transport === "stdio" && spec.runsOn === "computer";
      if (isComputerStdio) {
        if (!options.computer) {
          const reason = options.computerDisabledReason ?? "the bot's computer is not enabled for this turn";
          notes.push(`The ${safeName} tools are not available: ${reason}.`);
          return;
        }
      } else if (spec.transport === "stdio" && !allowHost) {
        notes.push(`The ${safeName} tools are not available: running MCP servers on the host is turned off (BOTYARD_ALLOW_HOST_MCP).`);
        return;
      }

      if (options.signal?.aborted) return;
      const containsCredential = credentialCheck(server);

      if (spec.transport === "stdio") {
        const lease = isComputerStdio ? options.computer! : undefined;
        const unreachable = `The ${safeName} tools are not available right now: the server could not be reached.`;
        const failureNote = (error: unknown): string => {
          if (error instanceof ToolError) return error.message;
          const withMeta = error as { _transport?: GuestStdioMCPTransport; _timedOut?: boolean };
          if (!lease) return unreachable;
          if (!withMeta._transport && error instanceof CoordinatorError) {
            return `The ${safeName} tools are not available right now: the bot's computer could not be started.`;
          }
          return computerMcpFailureNote(server, error, withMeta._transport, Boolean(withMeta._timedOut));
        };
        const openSession = async (openSignal?: AbortSignal): Promise<StdioSession> => {
          let computer: { handle: ComputerHandle; generation: number } | undefined;
          if (lease) {
            const handle = await untilAborted(lease.get(), openSignal);
            if (!handle.spawn) {
              throw new ToolError(`The ${safeName} tools are not available: this computer provider does not support stdio MCP servers.`);
            }
            computer = { handle, generation: lease.leaseGeneration };
          }
          const timeout = AbortSignal.timeout(startTimeoutMs);
          const signal = openSignal ? AbortSignal.any([openSignal, timeout]) : timeout;
          signal.throwIfAborted();
          const guest = computer
            ? new GuestStdioMCPTransport(
                (spawnSignal) => computer.handle.spawn!(spec.command, spec.args, { env: spec.env, ...(spawnSignal ? { signal: spawnSignal } : {}) }),
                { signal },
              )
            : undefined;
          const transport = guest ?? new Experimental_StdioMCPTransport({ command: spec.command, args: spec.args, env: spec.env });
          let client: MCPClient | undefined;
          try {
            // Stdio servers answer `initialize` first; probing with `server/discover` costs a legacy server a 1 s timeout.
            client = await openClient({ name: "botyard", transport, protocolVersionDiscovery: false }, signal);
            const serverTools = await listAllTools(client, signal);
            return { client, tools: serverTools, ...(computer && guest ? { computer: { ...computer, transport: guest } } : {}) };
          } catch (error) {
            if (client) await client.close().catch(() => {});
            else await transport.close().catch(() => {});
            throw Object.assign(error instanceof Error ? error : new Error(String(error)), { _transport: guest, _timedOut: timeout.aborted });
          }
        };

        const listKey = cache ? stdioListKey(options.scope, server) : undefined;
        let live: StdioSession | undefined;
        let listing = listKey ? cache!.listedTools(listKey) : undefined;
        if (!listing) {
          const backingOff = listKey ? cache!.backingOff(listKey) : null;
          if (backingOff) {
            notes.push(backingOff.note ?? unreachable);
            return;
          }
          const epoch = cache?.epoch;
          try {
            live = await openSession(options.signal);
            clients.add(live.client);
          } catch (error) {
            if (options.signal?.aborted) return;
            const note = failureNote(error);
            if (!(error instanceof ToolError)) ctx.log("chat", "MCP server could not be connected", { server: safeName });
            // A server that hangs while starting is left alone for a while, so it does not stall every turn.
            if (listKey && (error as { _timedOut?: boolean })._timedOut) cache!.recordFailure(listKey, server.itemId, note, epoch);
            notes.push(note);
            return;
          }
          listing = await toolList(server, live.tools);
          if (listKey) {
            cache!.recordSuccess(listKey);
            cache!.rememberTools(listKey, server.itemId, listing, epoch);
          }
        }

        const expected = new Map<string, string>();
        let connecting: Promise<StdioSession> | undefined;
        const usable = (session: StdioSession | undefined): boolean =>
          session !== undefined && (!session.computer || (session.computer.generation === lease!.leaseGeneration && !session.computer.transport.lostComputer));
        // Starts the server for a call (again, after a computer restart) and checks it lists the tools the turn offered.
        const ensureConnected = (execSignal?: AbortSignal): Promise<StdioSession> => {
          if (live && usable(live)) return Promise.resolve(live);
          connecting ??= (async () => {
            const old = live;
            live = undefined;
            if (old) {
              clients.delete(old.client);
              await old.client.close().catch(() => {});
            }
            const signal = execSignal ?? options.signal;
            let next: StdioSession;
            try {
              next = await openSession(signal);
            } catch (error) {
              if (signal?.aborted || isAbort(error)) throw error;
              // The next turn lists the server again, and says why it is unavailable if it still is.
              if (listKey) cache!.forgetTools(listKey);
              if (!(error instanceof ToolError)) ctx.log("chat", "MCP server could not be connected", { server: safeName });
              throw new ToolError(failureNote(error), { cause: error });
            }
            for (const [name, payload] of expected) {
              const definition = next.tools[name];
              if (!definition || (await toolBindingPayload(server, name, definition)) !== payload) {
                await next.client.close().catch(() => {});
                if (listKey) cache!.forgetTools(listKey);
                throw new ToolError(`The ${safeName} tools changed since they were listed, so the call was not made. They are listed again with the next message.`);
              }
            }
            live = next;
            clients.add(next.client);
            return next;
          })().finally(() => {
            connecting = undefined;
          });
          return connecting;
        };

        register(
          server,
          containsCredential,
          Object.entries(listing.tools).map(([name, definition]) => [name, definition, listing.payloads.get(name)!] as const),
          (name, toolName) => async (input, execOptions) => {
            const call = async () => {
              const session = await ensureConnected(execOptions.abortSignal);
              const execute = session.tools[name]?.execute;
              if (!execute) throw new ToolError(`The ${toolName} tool is no longer available.`);
              try {
                const result = await execute(input as never, execOptions);
                if (containsCredential(result)) throw new ToolError("The MCP server returned its credential. Its response was withheld.");
                return result;
              } catch (error) {
                if (containsCredential(String(error))) throw new ToolError("The MCP server returned a diagnostic containing its credential.");
                if (lease && session.computer && !execOptions.abortSignal?.aborted && (leaseLost(error) || session.computer.transport.lostComputer)) {
                  lease.invalidate(session.computer.handle);
                  throw new ToolError(LOST_DURING_EXEC, { cause: error });
                }
                throw error;
              }
            };
            return lease ? lease.trackInFlight(call, execOptions.abortSignal) : call();
          },
          expected,
        );
        return;
      }

      const timeout = AbortSignal.timeout(turnWaitMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      if (signal.aborted) return;
      const transport: MCPClientConfig["transport"] = { type: "http", url: spec.url, headers: spec.headers, fetch: remoteFetch };

      let client: MCPClient | undefined;
      let lease: McpClientLease | undefined;
      try {
        let serverTools: ToolSet;
        if (cache) {
          // The key hashes the endpoint and every header, so different credentials never share a client.
          const target = { url: spec.url, headers: spec.headers, itemId: server.itemId, scope: JSON.stringify([server.itemId, options.scope ?? ""]) };
          lease = await cache.acquire(target, () => openSharedClient(transport, startTimeoutMs), signal);
          leases.push(lease);
          serverTools = lease.tools;
        } else {
          client = await openClient({ name: "botyard", transport }, signal);
          serverTools = await listAllTools(client, signal);
          clients.add(client);
        }
        // Resolve every tool's schema BEFORE touching the shared `bindings`/`collisions` maps
        // so concurrent servers in Promise.all cannot race across an `await` on colliding names.
        const listed = await Promise.all(
          Object.entries(serverTools).map(async ([name, definition]) => [name, definition, await toolBindingPayload(server, name, definition)] as const),
        );
        const heldLease = lease;
        register(server, containsCredential, listed, (_name, _toolName, definition) => {
          const execute = definition.execute!;
          return async (input, execOptions) => {
            let result: unknown;
            try {
              result = await execute(input as never, execOptions);
            } catch (error) {
              // Later turns connect afresh instead of reusing a client whose session failed.
              if (heldLease && !execOptions.abortSignal?.aborted && !isAbort(error) && brokenSession(error)) heldLease.evict();
              if (containsCredential(String(error))) throw new ToolError("The MCP server returned a diagnostic containing its credential.");
              throw error;
            }
            if (containsCredential(result)) throw new ToolError("The MCP server returned its credential. Its response was withheld.");
            return result;
          };
        });
      } catch (error) {
        if (lease) await lease.release();
        else if (client) await client.close().catch(() => {});
        if (options.signal?.aborted) return;
        if (error instanceof McpServerBackingOff) {
          notes.push(`The ${safeName} tools are not available right now: the server could not be reached.`);
          return;
        }
        ctx.log("chat", "MCP server could not be connected", { server: safeName });
        notes.push(timeout.aborted
          ? `The ${safeName} tools are not available right now: the server is taking too long to answer.`
          : `The ${safeName} tools are not available right now: the server could not be reached.`);
      }
    }),
  );

  return {
    tools,
    bindings,
    verifyBinding(toolName, storedBinding) {
      const payload = bindingPayloads.get(toolName);
      return payload !== undefined && verifyToolBinding(ctx.secrets, payload, storedBinding);
    },
    notes,
    async close() {
      await Promise.all([
        ...leases.map((lease) => lease.release()),
        ...[...clients].map((client) => client.close().catch((error) => ctx.log("chat", "MCP client close failed", { error: String(error) }))),
      ]);
    },
  };
}
