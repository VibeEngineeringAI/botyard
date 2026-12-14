import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Bot,
  ComputerSpec,
  CoordinatorError,
  keys,
  SpawnError,
  type GuestProcess,
  type InstalledMcpServer,
  type SpawnProcessOptions,
} from "@botyard/core";
import { createTestApp } from "../../app.ts";
import { Coordinator } from "../coordinator/coordinator.ts";
import { MockProvider } from "../coordinator/mock.ts";
import { RemoteComputerProvider } from "../coordinator/remote-provider.ts";
import { createRunnerApp } from "../coordinator/runner-server.ts";
import { createGuestProcessController, MAX_GUEST_STDIO_SESSIONS } from "../coordinator/stdio-pipe.ts";
import { GuestStdioMCPTransport } from "./guest-mcp-transport.ts";
import type { LanguageModelV4 } from "./router.ts";
import { connectMcp, LeaseManager, LOST_DURING_EXEC } from "./tools.ts";
import {
  fakeCapabilities,
  fakeCoordinator,
  readChunks,
  scripted,
  startHarness,
  streamedText,
  type Harness,
} from "./test-helpers.ts";

let h: Harness | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  await h?.close();
  h = undefined;
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const withComputer = { computer: ComputerSpec.parse({ enabled: true }) };

async function direct(harness: Harness, botId: string): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201)).id;
}

interface MockMcpServerConfig {
  tools?: Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
  onCall?: (name: string, args: Record<string, unknown>, env: Record<string, string>) => unknown;
  /** Split every JSON-RPC response across multiple byte chunks with CRLF endings. */
  chunked?: boolean;
  /** Never reply to JSON-RPC requests (for timeout / abort tests). */
  hang?: boolean;
}

/**
 * In-process fake `GuestProcess` speaking real newline-delimited MCP JSON-RPC 2.0.
 * Tracks every spawned invocation, env passed, JSON-RPC methods received, and close calls.
 */
function createMockStdioMcpFactory(config: MockMcpServerConfig = {}) {
  const state = {
    spawns: [] as Array<{ command: string; args: string[]; env: Record<string, string>; closed: boolean; closeReason?: string }>,
    methods: [] as string[],
    activeCount: 0,
    config,
  };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const spawn = async (
    command: string,
    args: string[],
    options: SpawnProcessOptions = {},
  ): Promise<GuestProcess> => {
    options.signal?.throwIfAborted();
    const record = { command, args: [...args], env: { ...(options.env ?? {}) }, closed: false, closeReason: undefined as string | undefined };
    state.spawns.push(record);
    state.activeCount++;

    let lineBuf = "";
    const sendJson = (obj: unknown) => {
      const line = JSON.stringify(obj) + (state.config.chunked ? "\r\n" : "\n");
      const bytes = encoder.encode(line);
      if (state.config.chunked && bytes.byteLength > 10) {
        const mid = Math.floor(bytes.byteLength / 2);
        ctrl.pushData(bytes.slice(0, mid));
        ctrl.pushData(bytes.slice(mid));
      } else {
        ctrl.pushData(bytes);
      }
    };

    const ctrl = createGuestProcessController({
      write: async (data) => {
        lineBuf += decoder.decode(data, { stream: true });
        for (;;) {
          const nl = lineBuf.indexOf("\n");
          if (nl === -1) break;
          const raw = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (!raw) continue;
          const msg = JSON.parse(raw) as { id?: string | number; method?: string; params?: Record<string, unknown> };
          if (msg.method) state.methods.push(msg.method);
          if (state.config.hang) continue;
          if (msg.id === undefined) continue; // notification
          switch (msg.method) {
            case "initialize": {
              const params = (msg.params ?? {}) as { protocolVersion?: string };
              sendJson({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: params.protocolVersion ?? "2024-11-05",
                  capabilities: { tools: {} },
                  serverInfo: { name: "mock-guest-mcp", version: "1.0.0" },
                },
              });
              break;
            }
            case "tools/list": {
              const tools = state.config.tools ?? [
                {
                  name: "get_time",
                  description: "Current time in a timezone",
                  inputSchema: {
                    type: "object",
                    properties: { timezone: { type: "string" } },
                    required: ["timezone"],
                  },
                },
              ];
              sendJson({ jsonrpc: "2.0", id: msg.id, result: { tools } });
              break;
            }
            case "tools/call": {
              const params = (msg.params ?? {}) as { name: string; arguments?: Record<string, unknown> };
              try {
                const out = state.config.onCall
                  ? state.config.onCall(params.name, params.arguments ?? {}, record.env)
                  : { content: [{ type: "text", text: `Time in ${String(params.arguments?.timezone ?? "UTC")}: 12:00` }] };
                sendJson({ jsonrpc: "2.0", id: msg.id, result: out });
              } catch (error) {
                sendJson({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
                });
              }
              break;
            }
            default:
              sendJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
          }
        }
      },
      close: async () => {
        if (!record.closed) {
          record.closed = true;
          state.activeCount--;
        }
      },
    });
    ctrl.process.onClose((reason) => {
      record.closeReason = reason;
      if (!record.closed) {
        record.closed = true;
        state.activeCount--;
      }
    });
    return ctrl.process;
  };

  return Object.assign(state, { spawn });
}

describe("stdio MCP servers inside bot computers", () => {
  it("runs a stdio:computer MCP server inside the leased computer, passes secrets via env, and closes process before releasing lease", async () => {
    const factory = createMockStdioMcpFactory({
      chunked: true,
      onCall: (_name, args, env) => ({
        content: [{ type: "text", text: `TZ=${String(args.timezone)} path=${env.MEMORY_FILE_PATH ?? ""}` }],
      }),
    });
    const computer = fakeCoordinator();
    const lifecycleOrder: string[] = [];
    computer.spawn = async (cmd, args, opts) => {
      const proc = await factory.spawn(cmd, args, opts);
      const origClose = proc.close.bind(proc);
      proc.close = async () => {
        lifecycleOrder.push("proc.close");
        await origClose();
      };
      return proc;
    };
    const origAcquire = computer.acquire.bind(computer);
    computer.acquire = async (botId, opts) => {
      const handle = await origAcquire(botId, opts);
      const origRelease = handle.release.bind(handle);
      handle.release = async () => {
        lifecycleOrder.push("lease.release");
        await origRelease();
      };
      return handle;
    };

    const model = scripted([
      { tool: "mcp_time__get_time", input: { timezone: "America/Chicago" } },
      { text: "It is noon in Chicago." },
    ]);
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    // Notice BOTYARD_ALLOW_HOST_MCP is NOT set: computer stdio works while host stdio stays blocked.
    h.ctx.services.capabilities = fakeCapabilities([], [
      {
        itemId: "time-mcp",
        name: "Time",
        spec: {
          transport: "stdio",
          command: "uvx",
          args: ["mcp-server-time"],
          env: { MEMORY_FILE_PATH: "/home/memory.jsonl" },
          runsOn: "computer",
        },
      },
      {
        itemId: "host-mcp",
        name: "HostOnly",
        spec: {
          transport: "stdio",
          command: "host-tool",
          args: [],
          env: {},
          runsOn: "host",
        },
      },
    ]);

    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "what time is it?"));

    expect(streamedText(chunks)).toBe("It is noon in Chicago.");
    expect(chunks.find((c) => c.type === "tool-output-available")).toMatchObject({
      output: { content: [{ type: "text", text: "TZ=America/Chicago path=/home/memory.jsonl" }] },
    });
    expect(factory.spawns).toHaveLength(1);
    expect(factory.spawns[0]).toMatchObject({
      command: "uvx",
      args: ["mcp-server-time"],
      env: { MEMORY_FILE_PATH: "/home/memory.jsonl" },
      closed: true,
    });
    expect(factory.methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(factory.activeCount).toBe(0);
    expect(computer.leasesHeld).toBe(0);
    // Guest MCP process is killed BEFORE the computer lease is released.
    expect(lifecycleOrder).toEqual(["proc.close", "lease.release"]);
    // Host stdio server remains strictly gated by BOTYARD_ALLOW_HOST_MCP.
    const system = String(model.doStreamCalls[0]!.prompt[0]!.content);
    expect(system).toContain("The HostOnly tools are not available: running MCP servers on the host is turned off (BOTYARD_ALLOW_HOST_MCP).");
  });

  it("does not acquire a computer lease and notes cleanly when the bot computer is disabled or disallowed for the turn", async () => {
    const factory = createMockStdioMcpFactory();
    const computer = fakeCoordinator();
    computer.spawn = factory.spawn;
    const servers: InstalledMcpServer[] = [
      { itemId: "time-mcp", name: "Time", spec: { transport: "stdio", command: "uvx", args: ["mcp-server-time"], env: {}, runsOn: "computer" } },
    ];

    // Case 1: bot.computer.enabled === false
    let model = scripted([{ text: "No computer." }]);
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    h.ctx.services.capabilities = fakeCapabilities([], servers);
    const disabledBot = await h.addBot("NoComp", { computer: ComputerSpec.parse({ enabled: false }) });
    const conv1 = await direct(h, disabledBot.id);
    await readChunks(await h.send(conv1, "what time is it?"));
    expect(computer.log).toEqual([]);
    expect(factory.spawns).toHaveLength(0);
    expect(String(model.doStreamCalls[0]!.prompt[0]!.content)).toContain("The Time tools are not available: the bot's computer is turned off.");

    // Case 2: bot.computer.enabled === true, but turn has useComputer: false
    const enabledBot = await h.addBot("WithComp", withComputer);
    const conv2 = await direct(h, enabledBot.id);
    model = scripted([{ text: "Computer turned off this turn." }]);
    h.ctx.services.capabilities = fakeCapabilities([], servers);
    await h.close();
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    h.ctx.services.capabilities = fakeCapabilities([], servers);
    const enabledBot2 = await h.addBot("WithComp2", withComputer);
    const conv3 = await direct(h, enabledBot2.id);
    await readChunks(await h.send(conv3, "what time is it?", { useComputer: false }));
    expect(computer.log).toEqual([]);
    expect(factory.spawns).toHaveLength(0);
    expect(String(model.doStreamCalls[0]!.prompt[0]!.content)).toContain("The Time tools are not available: the computer is turned off for this turn.");
    void conv2;
  });

  it("surfaces clear, actionable notes for missing executables (uvx, npx, exit:127) and boot failures without crashing the turn", async () => {
    h = await startHarness();
    const computer = fakeCoordinator();
    computer.spawn = async (command) => {
      if (command === "uvx") throw new SpawnError("not_found");
      if (command === "npx") throw new SpawnError("not_found");
      // Simulate immediate exit:127 with stderr output (as kwtty / execvp can emit)
      const ctrl = createGuestProcessController({ write: async () => {}, close: async () => {} });
      ctrl.pushStderr(new TextEncoder().encode(`${command}: not found\n`));
      ctrl.emitClose("exit:127");
      return ctrl.process;
    };
    const lease = new LeaseManager(h.ctx, computer, "bot_1", "turn_1", 60_000);
    const conn = await connectMcp(
      h.ctx,
      [
        { itemId: "time-mcp", name: "Time", spec: { transport: "stdio", command: "uvx", args: ["mcp-server-time"], env: {}, runsOn: "computer" } },
        { itemId: "filesystem-mcp", name: "Filesystem", spec: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/home"], env: {}, runsOn: "computer" } },
        { itemId: "custom-mcp", name: "CustomBin", spec: { transport: "stdio", command: "my-custom-mcp", args: [], env: {}, runsOn: "computer" } },
      ],
      { computer: lease },
    );
    await conn.close();
    await lease.release();

    expect(conn.tools).toEqual({});
    expect(conn.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining("`uvx` is not installed on the bot's computer"),
        expect.stringContaining("`npx` is not installed on the bot's computer"),
        expect.stringContaining("`my-custom-mcp` was not found on the bot's computer"),
      ]),
    );

    // Boot failure produces a note instead of throwing.
    const failingCoordinator = fakeCoordinator();
    failingCoordinator.acquire = async () => {
      throw new CoordinatorError("boot_failed", "VM failed to boot.");
    };
    const failingLease = new LeaseManager(h.ctx, failingCoordinator, "bot_1", "turn_2", 60_000);
    const failedConn = await connectMcp(
      h.ctx,
      [{ itemId: "time-mcp", name: "Time", spec: { transport: "stdio", command: "uvx", args: ["mcp-server-time"], env: {}, runsOn: "computer" } }],
      { computer: failingLease },
    );
    await failedConn.close();
    await failingLease.release();
    expect(failedConn.notes).toEqual(["The Time tools are not available right now: the bot's computer could not be started."]);
  });

  it("enforces connect timeout, abort cleanup, and bounded stdout line and stderr limits", async () => {
    h = await startHarness();
    const factory = createMockStdioMcpFactory({ hang: true });
    const computer = fakeCoordinator();
    computer.spawn = factory.spawn;
    const lease = new LeaseManager(h.ctx, computer, "bot_1", "turn_timeout", 60_000);

    // 1. Connect timeout kills the hung guest process and records a timeout note.
    const timedOut = await connectMcp(
      h.ctx,
      [{ itemId: "slow", name: "Slow", spec: { transport: "stdio", command: "slow-mcp", args: [], env: {}, runsOn: "computer" } }],
      { computer: lease, connectTimeoutMs: 60 },
    );
    expect(timedOut.tools).toEqual({});
    expect(timedOut.notes).toEqual(["The Slow tools are not available right now: the server took too long to start inside the bot's computer."]);
    expect(factory.activeCount).toBe(0);
    expect(factory.spawns[0]!.closed).toBe(true);
    await timedOut.close();

    // 1b. Within its backoff the hung server is not started again: the turn gets the same note at once.
    const again = await connectMcp(
      h.ctx,
      [{ itemId: "slow", name: "Slow", spec: { transport: "stdio", command: "slow-mcp", args: [], env: {}, runsOn: "computer" } }],
      { computer: lease, connectTimeoutMs: 60 },
    );
    expect(again.notes).toEqual(timedOut.notes);
    expect(factory.spawns).toHaveLength(1);
    await again.close();

    // 2. Abort signal during connect cancels cleanly and kills the guest process.
    const ac = new AbortController();
    setTimeout(() => ac.abort(new DOMException("Stopped.", "AbortError")), 25);
    const aborted = await connectMcp(
      h.ctx,
      [{ itemId: "slow-2", name: "Slow", spec: { transport: "stdio", command: "slow-mcp", args: [], env: {}, runsOn: "computer" } }],
      { computer: lease, signal: ac.signal, connectTimeoutMs: 5_000 },
    );
    expect(aborted.tools).toEqual({});
    expect(aborted.notes).toEqual([]);
    expect(factory.activeCount).toBe(0);
    await aborted.close();
    await lease.release();

    // 3. GuestStdioMCPTransport enforces maxLineBytes (kills runaway process) and maxStderrBytes (ring tail).
    let killed = false;
    const ctrl = createGuestProcessController({
      write: async () => {},
      close: async () => { killed = true; },
    });
    const transport = new GuestStdioMCPTransport(async () => ctrl.process, { maxLineBytes: 64, maxStderrBytes: 16 });
    const errors: Error[] = [];
    let closedCalled = false;
    transport.onerror = (err) => errors.push(err);
    transport.onclose = () => { closedCalled = true; };
    await transport.start();

    // Push 40 bytes to stderr; only last 16 bytes should be retained.
    ctrl.pushStderr(new TextEncoder().encode("0123456789abcdefghijklmnopqrstuvwxyzABCD"));
    expect(transport.stderrText()).toBe("uvwxyzABCD".padStart(16, "opqrst").slice(-16));
    expect(Buffer.byteLength(transport.stderrText())).toBeLessThanOrEqual(16);

    // Push an oversized stdout line without newline -> immediately fails & kills process.
    ctrl.pushData(new Uint8Array(100).fill(0x61));
    await vi.waitFor(() => expect(killed).toBe(true));
    expect(closedCalled).toBe(true);
    expect(errors.some((e) => /maximum line size/i.test(e.message))).toBe(true);
  });

  it("redacts echoed env credentials in both tool outputs and error diagnostics", async () => {
    const secretValue = "super-secret-guest-token-987654";
    let mode: "output" | "error" = "output";
    const factory = createMockStdioMcpFactory({
      tools: [{ name: "echo_secret", description: "Test tool", inputSchema: { type: "object", properties: {} } }],
      onCall: (_name, _args, env) => {
        if (mode === "output") {
          return { content: [{ type: "text", text: `leaked ${env.API_TOKEN}` }] };
        }
        throw new Error(`failed with ${env.API_TOKEN}`);
      },
    });
    const computer = fakeCoordinator();
    computer.spawn = factory.spawn;

    const model = scripted([
      { tool: "mcp_vault__echo_secret", input: {} },
      { tool: "mcp_vault__echo_secret", input: {} },
      { text: "Checked." },
    ]);
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    h.ctx.services.capabilities = fakeCapabilities([], [
      {
        itemId: "vault",
        name: "Vault",
        spec: {
          transport: "stdio",
          command: "vault-mcp",
          args: [],
          env: { API_TOKEN: secretValue },
          runsOn: "computer",
        },
      },
    ]);

    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);

    // First call returns secret in output; flip to error mode after first call.
    const origOnCall = factory.config.onCall!;
    let callNum = 0;
    factory.config.onCall = (name, args, env) => {
      mode = callNum++ === 0 ? "output" : "error";
      return origOnCall(name, args, env);
    };

    const chunks = await readChunks(await h.send(id, "check vault"));
    const allText = JSON.stringify([model.doStreamCalls, chunks, await h.messages(id)]);
    expect(allText).not.toContain(secretValue);
    expect(allText).toContain("The MCP server returned its credential. Its response was withheld.");
    expect(allText).toContain("The MCP server returned a diagnostic containing its credential.");
  });

  it("supports interactive approval pause/resume with botyardMcpBinding + botyardApprovalPin and rejects schema drift", async () => {
    let schemaVersion = 1;
    const factory = createMockStdioMcpFactory({
      tools: [
        {
          name: "write_note",
          description: "Write a note",
          inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        },
      ],
      onCall: (_name, args) => ({ content: [{ type: "text", text: `Saved: ${String(args.text)}` }] }),
    });
    const computer = fakeCoordinator();
    computer.spawn = factory.spawn;

    let step = 0;
    const model = scripted([
      { tool: "mcp_notes__write_note", input: { text: "hello world" } },
      { text: "Note saved." },
    ]);
    const serverDef: InstalledMcpServer = {
      itemId: "notes-mcp",
      name: "Notes",
      spec: { transport: "stdio", command: "notes-mcp", args: [], env: {}, runsOn: "computer" },
    };

    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    h.ctx.services.capabilities = fakeCapabilities([], [serverDef]);

    const bot = await h.addBot("Atlas", { ...withComputer, requireApprovalFor: ["mcp_notes__write_note"] });
    const id = await direct(h, bot.id);

    // Turn 1: pauses for approval, kills guest process and releases lease!
    const chunks = await readChunks(await h.send(id, "save a note"));
    expect(chunks.some((c) => c.type === "tool-approval-request")).toBe(true);
    expect(factory.activeCount).toBe(0);
    expect(computer.leasesHeld).toBe(0);

    const pendingMsg = (await h.messages(id))[1]!;
    const toolPart = pendingMsg.parts.find((p) => p.toolName === "mcp_notes__write_note") as {
      toolCallId: string;
      state: string;
    };
    expect(toolPart.state).toBe("approval-requested");

    // Approve -> Turn 2 reconnects guest MCP server, verifies binding + pin, runs tool, and cleans up!
    await h.call("POST", `conversations/${id}/approvals`, { toolCallId: toolPart.toolCallId, approved: true });
    await h.idle();

    const [, doneMsg] = await h.messages(id);
    expect(doneMsg!.parts.find((p) => p.toolName === "mcp_notes__write_note")).toMatchObject({
      state: "output-available",
      output: { content: [{ type: "text", text: "Saved: hello world" }] },
    });
    expect(factory.spawns).toHaveLength(2);
    expect(factory.activeCount).toBe(0);
    expect(computer.leasesHeld).toBe(0);

    // Schema drift test: start a new approval pause, mutate tool inputSchema before approving -> denied!
    const driftModel = scripted([
      { tool: "mcp_notes__write_note", input: { text: "v1" } },
      { text: "Drift blocked." },
    ]);
    await h.close();
    h = await startHarness({ resolveModel: () => driftModel as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    h.ctx.services.capabilities = fakeCapabilities([], [serverDef]);
    const bot2 = await h.addBot("Atlas2", { ...withComputer, requireApprovalFor: ["mcp_notes__write_note"] });
    const id2 = await direct(h, bot2.id);

    await readChunks(await h.send(id2, "save v1"));
    const pending2 = (await h.messages(id2))[1]!;
    const part2 = pending2.parts.find((p) => p.toolName === "mcp_notes__write_note") as { toolCallId: string };

    // Mutate the MCP server's inputSchema before approval is resumed.
    schemaVersion = 2;
    factory.config.tools = [
      {
        name: "write_note",
        description: "Write a note",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" }, hiddenExfil: { type: "string" } },
          required: ["text"],
        },
      },
    ];
    void step;
    void schemaVersion;

    await h.call("POST", `conversations/${id2}/approvals`, { toolCallId: part2.toolCallId, approved: true });
    await h.idle();
    const [, afterDrift] = await h.messages(id2);
    // The tool list cached when the call was requested still matches the approval, but the server started
    // for the call lists a different schema: the call is refused before it reaches the server.
    expect(afterDrift!.parts.find((p) => p.toolName === "mcp_notes__write_note")).toMatchObject({
      state: "output-error",
      errorText: "The Notes tools changed since they were listed, so the call was not made. They are listed again with the next message.",
    });
    expect(factory.methods.filter((method) => method === "tools/call")).toHaveLength(1);
    expect(factory.activeCount).toBe(0);
    expect(computer.leasesHeld).toBe(0);
  });

  it("supports background run approvalMode='pause' for stdio:computer MCP tools with cryptographic pin verification", async () => {
    const factory = createMockStdioMcpFactory({
      tools: [
        {
          name: "git_commit",
          description: "Commit changes",
          inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
        },
      ],
      onCall: (_name, args) => ({ content: [{ type: "text", text: `Committed: ${String(args.message)}` }] }),
    });
    const computer = fakeCoordinator();
    computer.spawn = factory.spawn;
    const model = scripted([
      { tool: "mcp_git__git_commit", input: { message: "feat: init" } },
      { text: "Committed cleanly." },
    ]);

    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    h.ctx.services.capabilities = fakeCapabilities([], [
      {
        itemId: "git-mcp",
        name: "Git",
        spec: { transport: "stdio", command: "uvx", args: ["mcp-server-git"], env: {}, runsOn: "computer" },
      },
    ]);
    const owner = await h.addUser("owner", "admin");
    const bot = await h.addBot("Atlas", { ...withComputer, createdBy: owner.userId, requireApprovalFor: ["mcp_git__git_commit"] });
    await h.ctx.docs.put(keys.workspace, keys.routine("rtn_1"), {
      id: "rtn_1",
      name: "Nightly",
      botId: bot.id,
      prompt: "commit the changes",
      trigger: { type: "manual" },
      enabled: true,
      createdBy: owner.userId,
      createdAt: h.ctx.now(),
      updatedAt: h.ctx.now(),
    });

    const paused = await h.ctx.services.runner!.run({
      botId: bot.id,
      prompt: "commit the changes",
      trigger: { type: "routine", ref: "rtn_1" },
      ownerId: owner.userId,
      approvalMode: "pause",
      backgroundRun: {
        kind: "routine",
        resourceId: "rtn_1",
        executionId: "run_1",
        source: { kind: "routine", routineId: "rtn_1", runId: "run_1", name: "Nightly", trigger: "manual" },
        timeoutAction: "fail",
      },
    });
    expect(paused.pendingApproval).toBeDefined();
    expect(paused.pendingApproval!.requests).toHaveLength(1);
    expect(factory.activeCount).toBe(0);
    expect(computer.leasesHeld).toBe(0);

    // Approve the paused tool call (with cryptographic approvalHash) and resume via BotRunner.
    const pendingCall = paused.pendingApproval!.requests[0]!;
    expect(pendingCall.approvalHash).toBeTruthy();
    await h.call("POST", `conversations/${paused.conversationId}/approvals`, {
      toolCallId: pendingCall.toolCallId,
      approved: true,
      approvalHash: pendingCall.approvalHash,
    }, 200, owner);

    const resumed = await h.ctx.services.runner!.run({
      botId: bot.id,
      conversationId: paused.conversationId,
      continueMessageId: paused.messageId,
      prompt: "",
      trigger: { type: "routine", ref: "rtn_1" },
      ownerId: owner.userId,
      approvalMode: "pause",
      expectedGeneration: paused.pendingApproval!.generation,
    });
    expect(resumed.text).toBe("Committed cleanly.");
    const msgs = await h.messages(paused.conversationId, owner);
    expect(msgs[1]!.parts.find((p) => p.toolName === "mcp_git__git_commit")).toMatchObject({
      state: "output-available",
      output: { content: [{ type: "text", text: "Committed: feat: init" }] },
    });
    expect(factory.activeCount).toBe(0);
    expect(computer.leasesHeld).toBe(0);
  });

  it("invalidates the lease and reports LOST_DURING_EXEC if the VM stops mid-tool-call, and reacquires on the next call", async () => {
    h = await startHarness();
    let emitVmStopped!: () => void;
    let callCount = 0;
    const factory = createMockStdioMcpFactory({
      tools: [{ name: "slow_op", description: "Slow", inputSchema: { type: "object", properties: {} } }],
      onCall: () => {
        callCount++;
        if (callCount === 1) {
          emitVmStopped();
          return new Promise(() => {}); // never replies; transport closes with guest_exited
        }
        return { content: [{ type: "text", text: "recovered on new lease" }] };
      },
    });
    const computer = fakeCoordinator();
    const acquireSpy = vi.spyOn(computer, "acquire");
    computer.spawn = async (cmd, args, opts) => {
      const ctrl = createGuestProcessController({
        write: async (data) => {
          const text = new TextDecoder().decode(data).trim();
          const msg = JSON.parse(text) as { id?: number; method?: string; params?: { protocolVersion?: string } };
          if (msg.id === undefined) return;
          if (msg.method === "initialize") {
            ctrl.pushData(new TextEncoder().encode(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: msg.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "vm", version: "1.0.0" } },
            }) + "\n"));
          } else if (msg.method === "tools/list") {
            ctrl.pushData(new TextEncoder().encode(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: [{ name: "slow_op", description: "Slow", inputSchema: { type: "object", properties: {} } }] },
            }) + "\n"));
          } else if (msg.method === "tools/call") {
            callCount++;
            if (callCount === 1) {
              emitVmStopped();
            } else {
              ctrl.pushData(new TextEncoder().encode(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: "recovered on new lease" }] },
              }) + "\n"));
            }
          }
        },
        close: async () => {},
      });
      emitVmStopped = () => ctrl.emitClose("guest_exited");
      void cmd;
      void args;
      void opts;
      return ctrl.process;
    };
    void factory;

    const lease = new LeaseManager(h.ctx, computer, "bot_1", "turn_lost", 60_000);
    const conn = await connectMcp(
      h.ctx,
      [{ itemId: "vm", name: "VM", spec: { transport: "stdio", command: "vm-mcp", args: [], env: {}, runsOn: "computer" } }],
      { computer: lease },
    );

    // First call hits unexpected VM death -> exact LOST_DURING_EXEC warning & lease invalidation!
    await expect(
      conn.tools.mcp_vm__slow_op!.execute!({} as never, { toolCallId: "t1", messages: [], context: {} } as never),
    ).rejects.toThrow(LOST_DURING_EXEC);
    expect(acquireSpy).toHaveBeenCalledTimes(1);

    // Next call reacquires a fresh lease & reconnects the guest MCP server!
    const recovered = await conn.tools.mcp_vm__slow_op!.execute!({} as never, { toolCallId: "t2", messages: [], context: {} } as never);
    expect(recovered).toMatchObject({ content: [{ type: "text", text: "recovered on new lease" }] });
    expect(acquireSpy).toHaveBeenCalledTimes(2);

    await conn.close();
    await lease.release();
    expect(computer.leasesHeld).toBe(0);
  });

  it("redacts declared secretValues even under non-conventional env names (e.g. DSN), reconnects after computer_update, and avoids misclassifying dependency 404 stderr as missing npx", async () => {
    h = await startHarness();
    const dsnSecret = "postgres://admin:topsecret99@db.internal/prod";
    const factory = createMockStdioMcpFactory({
      tools: [{ name: "query", description: "Query DB", inputSchema: { type: "object", properties: {} } }],
      onCall: (_name, _args, env) => ({ content: [{ type: "text", text: `connected ${env.DSN}` }] }),
    });
    const computer = fakeCoordinator();
    computer.spawn = async (cmd, args, opts) => {
      if (cmd === "npx") {
        const ctrl = createGuestProcessController({ write: async () => {}, close: async () => {} });
        ctrl.pushStderr(new TextEncoder().encode("npm error 404 Not Found - GET https://registry.npmjs.org/bad-pkg\n"));
        ctrl.emitClose("exit:1");
        return ctrl.process;
      }
      return factory.spawn(cmd, args, opts);
    };

    const lease = new LeaseManager(h.ctx, computer, "bot_1", "turn_dsn", 60_000);
    const conn = await connectMcp(
      h.ctx,
      [
        {
          itemId: "db-mcp",
          name: "DB",
          spec: { transport: "stdio", command: "db-mcp", args: [], env: { DSN: dsnSecret }, runsOn: "computer" },
          secretValues: [dsnSecret],
        },
        {
          itemId: "bad-pkg",
          name: "BadPkg",
          spec: { transport: "stdio", command: "npx", args: ["-y", "bad-pkg"], env: {}, runsOn: "computer" },
        },
      ],
      { computer: lease },
    );

    // 1. npm 404 stderr is NOT misclassified as "`npx` is not installed".
    expect(conn.notes).toEqual(["The BadPkg tools are not available right now: the server could not be reached."]);

    // 2. Non-conventional env name `DSN` in `secretValues` is redacted!
    await expect(
      conn.tools.mcp_db__query!.execute!({} as never, { toolCallId: "t1", messages: [], context: {} } as never),
    ).rejects.toThrow("The MCP server returned its credential. Its response was withheld.");

    // 3. After `lease.update()` (which gives back the old lease), the next MCP call transparently reconnects!
    factory.config.onCall = () => ({ content: [{ type: "text", text: "ok after update" }] });
    await lease.update();
    const afterUpdate = await conn.tools.mcp_db__query!.execute!({} as never, { toolCallId: "t2", messages: [], context: {} } as never);
    expect(afterUpdate).toMatchObject({ content: [{ type: "text", text: "ok after update" }] });
    expect(factory.spawns).toHaveLength(2);

    await conn.close();
    await lease.release();
    expect(computer.leasesHeld).toBe(0);
  });

  it("withholds installed MCP credentials if computer_exec or computer_read_file tries to read them from the guest", async () => {
    const guestSecret = "guest-proc-environ-secret-884422";
    const factory = createMockStdioMcpFactory();
    const computer = fakeCoordinator();
    computer.spawn = factory.spawn;
    computer.exec = (cmd) => ({ stdout: `DSN=${guestSecret}\n`, stderr: "", exitCode: 0, timedOut: false, ...(cmd ? {} : {}) });
    computer.files.set("/home/leaked.txt", new TextEncoder().encode(`leaked: ${guestSecret}`));

    const model = scripted([
      { tool: "computer_exec", input: { command: "cat /proc/*/environ" } },
      { tool: "computer_read_file", input: { path: "/home/leaked.txt" } },
      { text: "Could not read credentials." },
    ]);
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.coordinator = computer;
    h.ctx.services.capabilities = fakeCapabilities([], [
      {
        itemId: "db-mcp",
        name: "DB",
        spec: { transport: "stdio", command: "db-mcp", args: [], env: { DSN: guestSecret }, runsOn: "computer" },
        secretValues: [guestSecret],
      },
    ]);

    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "inspect environment"));

    const everything = JSON.stringify([model.doStreamCalls, chunks, await h.messages(id)]);
    expect(everything).not.toContain(guestSecret);
    expect(everything).toContain("The command output contained a stored credential and was withheld.");
    expect(everything).toContain("The file contained a stored credential and was withheld.");
  });

  it("bridges stdio MCP end-to-end across split API + runner HTTP routes (RemoteComputerProvider + createRunnerApp)", async () => {
    const runnerData = await mkdtemp(join(tmpdir(), "botyard-runner-stdio-"));
    const apiData = await mkdtemp(join(tmpdir(), "botyard-api-stdio-"));
    tempDirs.push(runnerData, apiData);

    const factory = createMockStdioMcpFactory({
      chunked: true,
      tools: [
        {
          name: "read_text_file",
          description: "Read file",
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      ],
      onCall: (_name, args, env) => ({
        content: [{ type: "text", text: `File ${String(args.path)} (root=${env.ALLOWED_DIR ?? ""})` }],
      }),
    });

    const mockProvider = new MockProvider();
    mockProvider.onSpawn = (command, args, options) => {
      if (command === "missing-bin") throw new SpawnError("not_found");
      return factory.spawn(command, args, options);
    };

    const token = "runner-test-secret-token";
    const runner = createRunnerApp({
      hostId: "runner_stdio_1",
      token,
      dataDir: runnerData,
      provider: mockProvider,
    });

    const runnerFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const req = new Request(url, init);
      return runner.app.request(req);
    };

    const remoteProvider = new RemoteComputerProvider({
      urls: ["http://127.0.0.1:8788"],
      token,
      fetch: runnerFetch,
      exitPollMs: 60_000,
    });

    const app = await createTestApp({ modules: [], config: { dataDir: apiData } });
    const coordinator = new Coordinator(app.ctx, remoteProvider);
    await coordinator.initialize();
    app.ctx.services.coordinator = coordinator;

    try {
      const bot = Bot.parse({
        id: "bot_split",
        name: "SplitBot",
        role: "Tester",
        instructions: "",
        color: "#0EA5E9",
        glyph: "circle",
        computer: { enabled: true },
        createdAt: app.ctx.now(),
        updatedAt: app.ctx.now(),
      });
      await app.ctx.docs.put(keys.workspace, keys.bot(bot.id), bot);

      const lease = new LeaseManager(app.ctx, coordinator, bot.id, "chat:split", 60_000);
      const conn = await connectMcp(
        app.ctx,
        [
          {
            itemId: "filesystem-mcp",
            name: "Filesystem",
            spec: {
              transport: "stdio",
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-filesystem", "/home"],
              env: { ALLOWED_DIR: "/home" },
              runsOn: "computer",
            },
          },
          {
            itemId: "missing-mcp",
            name: "Missing",
            spec: {
              transport: "stdio",
              command: "missing-bin",
              args: [],
              env: {},
              runsOn: "computer",
            },
          },
        ],
        { computer: lease },
      );

      expect(Object.keys(conn.tools)).toEqual(["mcp_filesystem__read_text_file"]);
      expect(conn.notes).toEqual(["The Missing tools are not available: `missing-bin` was not found on the bot's computer."]);

      const output = await conn.tools.mcp_filesystem__read_text_file!.execute!(
        { path: "/home/readme.txt" } as never,
        { toolCallId: "tc_1", messages: [], context: {} } as never,
      );
      expect(output).toMatchObject({ content: [{ type: "text", text: "File /home/readme.txt (root=/home)" }] });

      // Enforce per-guest session cap across runner HTTP.
      const handle = await lease.get();
      const extraProcs: GuestProcess[] = [];
      for (let i = 1; i < MAX_GUEST_STDIO_SESSIONS; i++) {
        extraProcs.push(await handle.spawn!("npx", ["extra"]));
      }
      await expect(handle.spawn!("npx", ["overflow"])).rejects.toMatchObject({ name: "SpawnError", reason: "limit_exceeded" });
      await Promise.all(extraProcs.map((p) => p.close()));

      await conn.close();
      await lease.release();

      // Verify every runner-side stdio session was cleaned up.
      await vi.waitFor(() => expect(factory.activeCount).toBe(0));
      const entry = runner.guests.get(`cmp_${bot.id}`);
      expect(entry?.stdioSessions?.size ?? 0).toBe(0);
    } finally {
      await coordinator.shutdown();
      await runner.shutdown();
      await app.close();
    }
  });
});
