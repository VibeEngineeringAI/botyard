import { tool, type ToolSet } from "ai";
import { createMCPClient, type MCPClient, type MCPClientConfig } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { z } from "zod";
import type { Bot, ComputerCoordinator, ComputerHandle, InstalledMcpServer, InstalledSkill } from "@botyard/core";
import type { AppContext } from "../../context.ts";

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

  get(): Promise<ComputerHandle> {
    if (this.closed) return Promise.reject(new Error("This turn has ended, so the computer is no longer available to it."));
    this.handle ??= this.coordinator.acquire(this.botId, { holder: this.holder }).then(
      (handle) => {
        this.timer = setInterval(() => {
          handle.heartbeat().catch((error) => this.ctx.log("chat", "computer lease heartbeat failed", { botId: this.botId, error: String(error) }));
        }, this.heartbeatMs);
        this.timer.unref?.();
        return handle;
      },
      (error) => {
        this.handle = undefined; // a later tool call may try again
        throw error;
      },
    );
    return this.handle;
  }

  async release(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    const handle = await this.handle?.catch(() => null);
    this.handle = undefined;
    if (handle) {
      await handle.release().catch((error) => this.ctx.log("chat", "computer lease release failed", { botId: this.botId, error: String(error) }));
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
      execute: async ({ command, cwd, timeoutMs }) => {
        const computer = await lease.get();
        const result = await computer.exec(command, { ...(cwd ? { cwd } : {}), timeoutMs: timeoutMs ?? 60_000 });
        const stdout = cap(result.stdout);
        const stderr = cap(result.stderr, OUTPUT_CHARS / 2);
        return { exitCode: result.exitCode, stdout: stdout.text, stderr: stderr.text, timedOut: result.timedOut, truncated: stdout.truncated || stderr.truncated };
      },
    }),
    computer_write_file: tool({
      description: "Write a text file on your computer, replacing it if it exists.",
      inputSchema: z.object({ path: z.string().min(1), content: z.string().max(1_000_000) }),
      execute: async ({ path, content }) => {
        const computer = await lease.get();
        await computer.writeFile(path, content);
        return { ok: true as const, path, bytes: Buffer.byteLength(content) };
      },
    }),
    computer_read_file: tool({
      description: "Read a text file from your computer.",
      inputSchema: z.object({ path: z.string().min(1) }),
      execute: async ({ path }) => {
        const computer = await lease.get();
        const bytes = await computer.readFile(path);
        if (bytes.includes(0)) return { path, content: `(binary file, ${bytes.byteLength} bytes)`, bytes: bytes.byteLength, truncated: false };
        const content = cap(new TextDecoder().decode(bytes), FILE_CHARS);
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
        const wanted = name.replace(/^@/, "").trim().toLowerCase();
        const target = allBots.find((candidate) => candidate.id === name || candidate.name.toLowerCase() === wanted);
        if (!target) throw new Error(`There is no bot called "${name}".`);
        if (target.id === bot.id) throw new Error("You cannot message yourself.");
        if (bot.canMessage !== "all" && !bot.canMessage.includes(target.id)) throw new Error(`${bot.name} is not allowed to message ${target.name}.`);
        if (chain.includes(target.id)) {
          throw new Error(`${target.name} is already working on a request earlier in this chain of messages, so it cannot be asked again until that finishes.`);
        }
        if (chain.length >= MAX_CHAIN_DEPTH) throw new Error(`Bots can pass a request along at most ${MAX_CHAIN_DEPTH} levels deep. Answer with what you have.`);
        return options.send(target, message, abortSignal);
      },
    }),
  };
}

export function messageableBots(bot: Bot, allBots: Bot[]): Bot[] {
  return allBots.filter((other) => other.id !== bot.id && (bot.canMessage === "all" || bot.canMessage.includes(other.id)));
}

function findSkill(skills: InstalledSkill[], name: string): InstalledSkill {
  const wanted = name.trim().toLowerCase();
  const skill = skills.find((s) => s.name.toLowerCase() === wanted || s.itemId === name.trim());
  if (!skill) throw new Error(`There is no skill called "${name}". Installed skills: ${skills.map((s) => s.name).join(", ")}.`);
  return skill;
}

export function skillTools(skills: InstalledSkill[]): ToolSet {
  return {
    load_skill: tool({
      description: "Load a skill's instructions. Do this before using a skill.",
      inputSchema: z.object({ name: z.string().min(1).describe("The skill's name.") }),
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

export interface McpConnection {
  tools: ToolSet;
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
  const allowHost = ctx.config.env.BOTYARD_ALLOW_HOST_MCP === "1";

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
      let timer: ReturnType<typeof setTimeout> | undefined;
      const transport: MCPClientConfig["transport"] =
        spec.transport === "http"
          ? { type: "http", url: spec.url, headers: spec.headers, ...(options.fetch ? { fetch: options.fetch } : {}) }
          : new Experimental_StdioMCPTransport({ command: spec.command, args: spec.args, env: spec.env });
      const connecting: Promise<MCPClient> = createMCPClient({ name: "botyard", transport });
      try {
        const client = await Promise.race([
          connecting,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${MCP_CONNECT_TIMEOUT_MS / 1000} seconds`)), MCP_CONNECT_TIMEOUT_MS);
          }),
        ]);
        clients.push(client);
        const serverTools = await client.tools();
        const prefix = `mcp_${slug(server.name)}__`;
        for (const [name, definition] of Object.entries(serverTools)) {
          tools[`${prefix}${name.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64)] = definition as ToolSet[string];
        }
      } catch (error) {
        // If it connects after we gave up, close it so the connection does not leak.
        connecting.then((late) => (clients.includes(late) ? undefined : late.close())).catch(() => {});
        ctx.log("chat", "MCP server could not be connected", { server: server.name, error: String(error) });
        notes.push(`The ${server.name} tools are not available right now: the server could not be reached.`);
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  return {
    tools,
    notes,
    async close() {
      await Promise.all(clients.map((client) => client.close().catch((error) => ctx.log("chat", "MCP client close failed", { error: String(error) }))));
    },
  };
}
