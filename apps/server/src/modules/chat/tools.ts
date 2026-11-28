import { createHmac } from "node:crypto";
import { tool, type ToolSet } from "ai";
import { createMCPClient, type MCPClient, type MCPClientConfig } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { z } from "zod";
import { computerIdForBot, differentCreators, mayMessage, type Bot, type ComputerCoordinator, type ComputerHandle, type ComputerUpdate, type InstalledMcpServer, type InstalledSkill } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { toolServerFetch } from "../marketplace/toolservers.ts";

/** A bot asking a bot asking a bot is the deepest chain allowed. */
export const MAX_CHAIN_DEPTH = 3;
const OUTPUT_CHARS = 8_000;
const FILE_CHARS = 20_000;
const MCP_CONNECT_TIMEOUT_MS = 10_000;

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

/**
 * One computer lease per turn, taken on first use, renewed while the turn runs,
 * and given back when the turn ends.
 */
export class LeaseManager {
  private handle?: Promise<ComputerHandle>;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private inFlight = 0;
  private idleWaiters: (() => void)[] = [];
  private updating?: Promise<void>;
  /** The give-backs started so far, in order: a release waits for one an update began. */
  private givingBack: Promise<void> = Promise.resolve();
  private readonly ctx: AppContext;
  private readonly coordinator: ComputerCoordinator;
  private readonly botId: string;
  private readonly holder: string;
  private readonly heartbeatMs: number;

  constructor(ctx: AppContext, coordinator: ComputerCoordinator, botId: string, holder: string, heartbeatMs: number) {
    this.ctx = ctx;
    this.coordinator = coordinator;
    this.botId = botId;
    this.holder = holder;
    this.heartbeatMs = heartbeatMs;
  }

  private acquire(): Promise<ComputerHandle> {
    if (this.closed) return Promise.reject(new Error("This turn has ended, so the computer is no longer available to it."));
    if (!this.handle) {
      const pending = this.coordinator.acquire(this.botId, { holder: this.holder }).then(
        async (handle) => {
          if (this.closed || this.handle !== pending) {
            await handle.release().catch((error) => this.ctx.log("chat", "computer lease release failed", { botId: this.botId, error: String(error) }));
            throw new Error(this.closed ? "The turn ended while waiting for its computer." : "The computer lease was given back while waiting for it.");
          }
          this.timer = setInterval(() => {
            handle.heartbeat().catch((error) => this.ctx.log("chat", "computer lease heartbeat failed", { botId: this.botId, error: String(error) }));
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

  /** Runs a tool operation under the turn's lease so an update cannot restart the computer mid-call. */
  async run<T>(fn: (handle: ComputerHandle) => Promise<T>): Promise<T> {
    while (this.updating) await this.updating;
    if (this.closed) throw new Error("This turn has ended, so the computer is no longer available to it.");
    this.inFlight++;
    try {
      const handle = await this.acquire();
      return await fn(handle);
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) {
        const waiters = this.idleWaiters.splice(0);
        for (const wake of waiters) wake();
      }
    }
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
    this.handle = undefined;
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

export function computerTools(lease: LeaseManager): ToolSet {
  return {
    computer_exec: tool({
      description: "Run a shell command (sh -lc) on your Linux computer and get its exit code and output.",
      inputSchema: z.object({
        command: z.string().min(1).describe("The shell command to run."),
        cwd: z.string().optional().describe("Working directory."),
        timeoutMs: z.number().int().min(1_000).max(600_000).optional().describe("Default 60000."),
      }),
      execute: ({ command, cwd, timeoutMs }) => lease.run(async (computer) => {
        const result = await computer.exec(command, { ...(cwd ? { cwd } : {}), timeoutMs: timeoutMs ?? 60_000 });
        const stdout = cap(result.stdout);
        const stderr = cap(result.stderr, OUTPUT_CHARS / 2);
        return { exitCode: result.exitCode, stdout: stdout.text, stderr: stderr.text, timedOut: result.timedOut, truncated: stdout.truncated || stderr.truncated };
      }),
    }),
    computer_write_file: tool({
      description: "Write a text file on your computer, replacing it if it exists.",
      inputSchema: z.object({ path: z.string().min(1), content: z.string().max(1_000_000) }),
      execute: ({ path, content }) => lease.run(async (computer) => {
        await computer.writeFile(path, content);
        return { ok: true as const, path, bytes: Buffer.byteLength(content) };
      }),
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
      execute: ({ path }) => lease.run(async (computer) => {
        const bytes = await computer.readFile(path);
        if (bytes.includes(0)) return { path, content: `(binary file, ${bytes.byteLength} bytes)`, bytes: bytes.byteLength, truncated: false };
        const content = cap(new TextDecoder().decode(bytes), FILE_CHARS);
        return { path, content: content.text, bytes: bytes.byteLength, truncated: content.truncated };
      }),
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

/** Suppress diagnostics that echo credentials from conventional auth headers or environment variables. */
function credentialCheck(server: InstalledMcpServer): (value: unknown) => boolean {
  const spec = server.spec;
  const fields = spec.transport === "http" ? spec.headers : spec.env;
  const patterns = Object.entries(fields)
    .filter(([name]) => /authorization|cookie|password|secret|token|api[-_]?key/i.test(name))
    .flatMap(([, value]) => [value, value.replace(/^(?:Basic|Bearer)\s+/i, "")])
    .filter(Boolean)
    .map(value => {
      const literal = JSON.stringify(value).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(value.length < 4 ? `(?<![a-zA-Z0-9_])${literal}(?![a-zA-Z0-9_])` : literal);
    });
  return value => {
    if (!patterns.length) return false;
    const json = JSON.stringify(value) ?? "";
    return patterns.some(pattern => pattern.test(json));
  };
}

export interface McpConnection {
  tools: ToolSet;
  bindings: Map<string, string>;
  notes: string[];
  close(): Promise<void>;
}

/**
 * Connects the bot's MCP servers for one turn. A server that cannot be reached
 * is skipped with a note for the model; it never fails the turn.
 */
export async function connectMcp(
  ctx: AppContext,
  servers: InstalledMcpServer[],
  options: { fetch?: typeof fetch; signal?: AbortSignal },
): Promise<McpConnection> {
  const tools: ToolSet = {};
  const notes: string[] = [];
  const clients: MCPClient[] = [];
  const bindings = new Map<string, string>();
  const collisions = new Set<string>();
  const allowHost = ctx.config.env.BOTYARD_ALLOW_HOST_MCP === "1";
  // Remote tool servers are reached from the server's network: each request goes to the address that was checked.
  const remoteFetch = options.fetch ?? toolServerFetch({ allow: ctx.config.env.BOTYARD_MCP_ALLOW });

  await Promise.all(
    servers.map(async (server) => {
      const spec = server.spec;
      if (spec.transport === "stdio" && spec.runsOn === "computer") {
        notes.push(`The ${server.name} tools are not available: MCP servers that run inside the bot's computer are not supported yet.`);
        return;
      }
      if (spec.transport === "stdio" && !allowHost) {
        notes.push(`The ${server.name} tools are not available: running MCP servers on the host is turned off (BOTYARD_ALLOW_HOST_MCP).`);
        return;
      }
      const timeout = AbortSignal.timeout(MCP_CONNECT_TIMEOUT_MS);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      if (signal.aborted) return;
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const transport: MCPClientConfig["transport"] =
        spec.transport === "http"
          ? { type: "http", url: spec.url, headers: spec.headers, fetch: remoteFetch }
          : new Experimental_StdioMCPTransport({ command: spec.command, args: spec.args, env: spec.env });
      const connecting: Promise<MCPClient> = createMCPClient({ name: "botyard", transport });
      let client: MCPClient | undefined;
      try {
        client = await Promise.race([connecting, aborted]);
        const serverTools = await Promise.race([client.tools(), aborted]);
        clients.push(client);
        const containsCredential = credentialCheck(server);
        const prefix = `mcp_${slug(server.name)}__`;
        for (const [name, definition] of Object.entries(serverTools)) {
          if (containsCredential([name, definition])) continue;
          const toolName = `${prefix}${name.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
          if (collisions.has(toolName)) continue;
          if (bindings.has(toolName)) {
            collisions.add(toolName);
            bindings.delete(toolName);
            delete tools[toolName];
            notes.push(`The tool ${toolName} is unavailable because multiple installed tools use that name.`);
            continue;
          }
          // Keep the endpoint, command and expanded credentials out of the stored approval.
          const target = spec.transport === "http"
            ? [spec.url, Object.entries(spec.headers).sort()]
            : [spec.command, spec.args, Object.entries(spec.env).sort()];
          bindings.set(toolName, createHmac("sha256", ctx.config.secretKey).update(JSON.stringify([server.itemId, name, target])).digest("hex"));
          const execute = definition.execute!;
          tools[toolName] = {
            ...definition,
            execute: async (input, options) => {
              try {
                const result = await execute(input as never, options);
                if (containsCredential(result)) throw new ToolError("The MCP server returned its credential. Its response was withheld.");
                return result;
              } catch (error) {
                if (containsCredential(String(error))) throw new ToolError("The MCP server returned a diagnostic containing its credential.");
                throw error;
              }
            },
          } as ToolSet[string];
        }
      } catch {
        if (client) await client.close().catch(() => {});
        else void connecting.then(late => late.close()).catch(() => {});
        ctx.log("chat", "MCP server could not be connected", { server: server.name });
        notes.push(`The ${server.name} tools are not available right now: the server could not be reached.`);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }),
  );

  return {
    tools,
    bindings,
    notes,
    async close() {
      await Promise.all(clients.map((client) => client.close().catch((error) => ctx.log("chat", "MCP client close failed", { error: String(error) }))));
    },
  };
}
