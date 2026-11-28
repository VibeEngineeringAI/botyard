import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerSpec, CoordinatorError, type ComputerHandle, type InstalledMcpServer, type ModelRef } from "@botyard/core";
import botsModule from "../bots/index.ts";
import { UNATTENDED_DENIAL, EXPIRED_DENIAL } from "./engine.ts";
import type { LanguageModelV4 } from "./router.ts";
import { computerTools, connectMcp, LeaseManager, LOST_DURING_EXEC, ToolError } from "./tools.ts";
import { McpClientCache } from "../marketplace/toolservers.ts";
import {
  fakeCapabilities,
  fakeCoordinator,
  lastRole,
  readChunks,
  scripted,
  startHarness,
  streamedText,
  type Harness,
} from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const withComputer = { computer: ComputerSpec.parse({ enabled: true }) };

async function direct(harness: Harness, botId: string): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201)).id;
}

const toolParts = (parts: Record<string, unknown>[]) => parts.filter((p) => String(p.type).startsWith("tool-"));

describe("computer tools", () => {
  it("runs a backticked command with one lease per turn, then releases it", async () => {
    h = await startHarness({ heartbeatMs: 5 });
    const computer = fakeCoordinator();
    computer.exec = async (command) => {
      await new Promise((r) => setTimeout(r, 30));
      return { stdout: `Linux atlas-01\n`, stderr: "", exitCode: 0, timedOut: false, command } as never;
    };
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "please check `uname -a`"));
    expect(chunks.find((c) => c.type === "tool-input-available")).toMatchObject({ toolName: "computer_exec", input: { command: "uname -a" } });
    expect(chunks.find((c) => c.type === "tool-output-available").output).toMatchObject({ exitCode: 0, stdout: "Linux atlas-01\n", truncated: false });
    expect(streamedText(chunks)).toContain("I ran `uname -a` on my computer. It finished successfully.");
    expect(computer.log).toEqual([`acquire ${bot.id} chat:${id}`, "exec uname -a", `release ${bot.id}`]);
    expect(computer.heartbeats).toBeGreaterThan(0);
    expect(computer.leasesHeld).toBe(0);
    const answer = (await h.messages(id))[1]!;
    expect(toolParts(answer.parts)).toEqual([expect.objectContaining({ type: "tool-computer_exec", state: "output-available" })]);
  });

  it("caps long output and releases the lease when the command fails", async () => {
    h = await startHarness();
    const computer = fakeCoordinator();
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);

    computer.exec = () => ({ stdout: "y\n".repeat(20_000), stderr: "", exitCode: 0, timedOut: false });
    const long = await readChunks(await h.send(id, "run yes | head -n 20000"));
    const output = long.find((c) => c.type === "tool-output-available").output;
    expect(output.truncated).toBe(true);
    expect(output.stdout.length).toBeLessThan(8_100);
    expect(output.stdout).toContain("characters cut");

    computer.exec = () => {
      throw new Error("The computer has stopped.");
    };
    const failed = await readChunks(await h.send(id, "`ls`"));
    expect(failed.find((c) => c.type === "tool-output-error").errorText).toBe("The computer has stopped.");
    expect(streamedText(failed)).toContain("The `computer_exec` tool failed: The computer has stopped.");
    expect(computer.log.filter((l) => l.startsWith("release"))).toHaveLength(2);
    expect(computer.leasesHeld).toBe(0);
  });

  it("gives no computer tools when the request opts out or no coordinator is running", async () => {
    h = await startHarness();
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const noService = await readChunks(await h.send(id, "`ls`"));
    expect(streamedText(noService)).toContain("I don't have a computer for this turn");
    h.ctx.services.coordinator = fakeCoordinator();
    const optedOut = await readChunks(await h.send(id, "`ls`", { useComputer: false }));
    expect(optedOut.some((c) => c.type === "tool-input-available")).toBe(false);
  });

  it("writes and reads files", async () => {
    const model = scripted([
      { tool: "computer_write_file", input: { path: "/home/bot/notes.txt", content: "hello file" } },
      { tool: "computer_read_file", input: { path: "/home/bot/notes.txt" } },
      { text: "done" },
    ]);
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    const computer = fakeCoordinator();
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", withComputer);
    const chunks = await readChunks(await h.send(await direct(h, bot.id), "save a note"));
    const outputs = chunks.filter((c) => c.type === "tool-output-available").map((c) => c.output);
    expect(outputs).toEqual([
      { ok: true, path: "/home/bot/notes.txt", bytes: 10 },
      { path: "/home/bot/notes.txt", content: "hello file", bytes: 10, truncated: false },
    ]);
    expect(computer.log.filter((l) => l.startsWith("acquire"))).toHaveLength(1);
    expect(computer.leasesHeld).toBe(0);
  });

  it("gives the turn's lease back before updating the computer, and takes a new one afterwards", async () => {
    const model = scripted([
      { tool: "computer_exec", input: { command: "cat /usr/lib/kw-image" } },
      { tool: "computer_update", input: {} },
      { tool: "computer_exec", input: { command: "cat /usr/lib/kw-image" } },
      { text: "done" },
    ]);
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    const computer = fakeCoordinator();
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "update your computer"));
    expect(chunks.filter((c) => c.type === "tool-output-available").map((c) => c.output)[1]).toEqual({
      outcome: "updated", message: "The computer restarted onto the newest base image.", image: "mock-alpine:2",
    });
    expect(computer.log).toEqual([
      `acquire ${bot.id} chat:${id}`, "exec cat /usr/lib/kw-image", `release ${bot.id}`,
      `update cmp_${bot.id} with 0 leases held`,
      `acquire ${bot.id} chat:${id}`, "exec cat /usr/lib/kw-image", `release ${bot.id}`,
    ]);
    expect(computer.leasesHeld).toBe(0);
  });

  it("waits for an in-flight exec to finish before updating, and queues later calls behind the update", async () => {
    h = await startHarness();
    const { LeaseManager, computerTools } = await import("./tools.ts");
    const computer = fakeCoordinator();
    let execStarted!: () => void;
    const execEntered = new Promise<void>((resolve) => { execStarted = resolve; });
    let finishExec!: () => void;
    const execGate = new Promise<void>((resolve) => { finishExec = resolve; });
    let updateStarted!: () => void;
    const updateEntered = new Promise<void>((resolve) => { updateStarted = resolve; });
    let finishUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => { finishUpdate = resolve; });

    computer.exec = async (command) => {
      if (command === "slow") {
        execStarted();
        await execGate;
        computer.log.push("exec-done slow");
      }
      return { stdout: `ran: ${command}\n`, stderr: "", exitCode: 0, timedOut: false };
    };
    const originalUpdate = computer.update!;
    computer.update = async (computerId) => {
      updateStarted();
      await updateGate;
      return originalUpdate(computerId);
    };

    const lease = new LeaseManager(h.ctx, computer, "bot", "turn", 1_000);
    const tools = computerTools(lease);
    const opts = { toolCallId: "t", messages: [], context: undefined };
    const exec1 = tools.computer_exec!.execute!({ command: "slow" } as never, opts);
    await execEntered;

    // Start update while slow exec is still running, and a second exec while update is pending.
    const updating = tools.computer_update!.execute!({} as never, opts);
    const exec2 = tools.computer_exec!.execute!({ command: "after" } as never, opts);
    await Promise.resolve();
    expect(computer.leasesHeld).toBe(1);
    expect(computer.log).toEqual(["acquire bot turn", "exec slow"]);

    finishExec();
    await exec1;
    await updateEntered;
    expect(computer.leasesHeld).toBe(0);
    expect(computer.log).toEqual(["acquire bot turn", "exec slow", "exec-done slow", "release bot"]);

    finishUpdate();
    await updating;
    await exec2;
    await lease.release();
    expect(computer.leasesHeld).toBe(0);
    expect(computer.log).toEqual([
      "acquire bot turn", "exec slow", "exec-done slow", "release bot",
      "update cmp_bot with 0 leases held",
      "acquire bot turn", "exec after", "release bot",
    ]);
  });

  it("lets a pending acquire finish before an update gives the lease back, and leaves no heartbeat running", async () => {
    h = await startHarness();
    const { LeaseManager } = await import("./tools.ts");
    const coordinator = fakeCoordinator();
    coordinator.acquireDelayMs = 50;
    vi.useFakeTimers();
    try {
      const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 10);
      const acquiring = lease.run(async computer => computer);
      const updating = lease.update();
      await vi.advanceTimersByTimeAsync(50);
      await updating;
      await acquiring.catch(() => {});
      await vi.advanceTimersByTimeAsync(200);
      expect(coordinator.heartbeats).toBe(0);
      expect(coordinator.leasesHeld).toBe(0);
      expect(coordinator.log).toEqual(["acquire bot turn", "release bot", "update cmp_bot with 0 leases held"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("message_bot", () => {
  it("asks another bot in a bot-dm conversation and returns its reply", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas", { role: "Research" });
    const juno = await h.addBot("Juno", { role: "Ops" });
    const id = await direct(h, atlas.id);
    const chunks = await readChunks(await h.send(id, "ask Juno whether the launch is on schedule"));
    expect(chunks.find((c) => c.type === "tool-input-available")).toMatchObject({ toolName: "message_bot", input: { bot: "Juno", message: "the launch is on schedule" } });
    const output = chunks.find((c) => c.type === "tool-output-available").output;
    expect(output).toMatchObject({ botId: juno.id, botName: "Juno", reply: expect.stringContaining("Juno here.") });
    expect(streamedText(chunks)).toContain('Juno replied: "Juno here.');

    const dms = (await h.call("GET", "conversations?kind=bot-dm")).items;
    expect(dms).toHaveLength(1);
    expect(dms[0]).toMatchObject({ id: output.conversationId, kind: "bot-dm", botIds: [atlas.id, juno.id], title: "Atlas ↔ Juno" });
    expect((await h.call("GET", "conversations")).items.map((c: { id: string }) => c.id)).toEqual([id]);
    const dm = await h.messages(output.conversationId);
    expect(dm.map((m) => [m.role, m.author])).toEqual([
      ["user", { type: "bot", botId: atlas.id }],
      ["assistant", { type: "bot", botId: juno.id }],
    ]);
    expect(dm[0]!.meta.trigger).toBe(`bot:${atlas.id}`);
    expect(h.events).toContainEqual({ type: "bot.working", conversationId: output.conversationId, botId: juno.id, active: true });
    expect(h.events).toContainEqual({ type: "bot.working", conversationId: output.conversationId, botId: juno.id, active: false });

    // A second question reuses the same bot-dm conversation, and Juno sees the earlier exchange.
    await readChunks(await h.send(id, "ask Juno to list blockers"));
    expect((await h.call("GET", "conversations?kind=bot-dm")).items).toHaveLength(1);
    expect(await h.messages(output.conversationId)).toHaveLength(4);
  });

  function perBot(models: Record<string, LanguageModelV4>) {
    return (_: unknown, ref: ModelRef) => models[ref.model];
  }
  const routed = (model: string) => ({ routing: { primary: { provider: "prv_demo", model }, fallbacks: [] } });

  it("refuses bots the sender may not message, itself, and unknown bots", async () => {
    const steps = [
      { tool: "message_bot", input: { bot: "Juno", message: "hi" } },
      { tool: "message_bot", input: { bot: "Atlas", message: "hi" } },
      { tool: "message_bot", input: { bot: "Nobody", message: "hi" } },
      { text: "ok" },
    ];
    h = await startHarness({ resolveModel: perBot({ atlas: scripted(steps) }) });
    const atlas = await h.addBot("Atlas", { ...routed("atlas"), canMessage: ["bot_wren"] });
    await h.addBot("Juno");
    await h.addBot("Wren");
    const chunks = await readChunks(await h.send(await direct(h, atlas.id), "go"));
    expect(chunks.filter((c) => c.type === "tool-output-error").map((c) => c.errorText)).toEqual([
      "Atlas is not allowed to message Juno.",
      "You cannot message yourself.",
      'There is no bot called "Nobody".',
    ]);
    expect((await h.call("GET", "conversations?kind=bot-dm")).items).toHaveLength(0);
  });

  it("lets bots of two different people talk only while both creators agree, and either can stop it", async () => {
    const ask = (prompt: unknown[]) => (lastRole(prompt) === "tool" ? { text: "done" } : { tool: "message_bot", input: { bot: "Juno", message: "hi" } });
    h = await startHarness({ resolveModel: perBot({ atlas: scripted(ask), juno: scripted(() => ({ text: "juno here" })) }) }, { BOTYARD_SEED: "off" }, undefined, [botsModule]);
    const ada = await h.addUser("u_ada");
    const mo = await h.addUser("u_mo");
    // Atlas may message "all" bots, but that covers only bots with its own creator.
    const atlas = await h.addBot("Atlas", { ...routed("atlas"), createdBy: ada.userId });
    const juno = await h.addBot("Juno", { ...routed("juno"), createdBy: mo.userId });
    await h.addBot("Wren", { createdBy: ada.userId }); // so Atlas has message_bot at all
    const chat = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, ada);
    const outcome = async () => {
      const chunks = await readChunks(await h!.send(chat.id, "go", {}, ada));
      return chunks.find((c) => c.type === "tool-output-error")?.errorText ?? chunks.find((c) => c.type === "tool-output-available")?.output.reply;
    };
    expect(await outcome()).toBe("Juno has a different creator. Atlas can talk with it only while both creators have connected the two bots in their details.");
    await h.call("PATCH", `bots/${atlas.id}`, { connectedBots: [juno.id] }, 200, ada);
    expect(await outcome()).toBe("Juno has a different creator, who has not agreed to it talking with Atlas (or has stopped it).");
    // Only Juno's creator can agree for Juno.
    await h.call("PATCH", `bots/${juno.id}`, { connectedBots: [atlas.id] }, 403, ada);
    await h.call("PATCH", `bots/${juno.id}`, { connectedBots: [atlas.id] }, 200, mo);
    expect(await outcome()).toBe("juno here");
    // Either side ends it.
    await h.call("PATCH", `bots/${juno.id}`, { connectedBots: [] }, 200, mo);
    expect(await outcome()).toContain("has not agreed");
    await h.call("PATCH", `bots/${juno.id}`, { connectedBots: [atlas.id] }, 200, mo);
    await h.call("PATCH", `bots/${atlas.id}`, { connectedBots: [] }, 200, ada);
    expect(await outcome()).toContain("only while both creators have connected");
  });

  it("refuses chains deeper than three bots", async () => {
    // Atlas -> Juno -> Wren -> Pike: Wren's message to Pike is refused.
    const ask = (name: string, done: string) => (prompt: unknown[]) =>
      lastRole(prompt) === "tool" ? { text: done } : { tool: "message_bot", input: { bot: name, message: "pass it on" } };
    h = await startHarness({ resolveModel: perBot({ atlas: scripted(ask("Juno", "atlas done")), juno: scripted(ask("Wren", "juno done")), wren: scripted(ask("Pike", "wren done")), pike: scripted([{ text: "pike" }]) }) });
    const atlas = await h.addBot("Atlas", routed("atlas"));
    const juno = await h.addBot("Juno", routed("juno"));
    const wren = await h.addBot("Wren", routed("wren"));
    await h.addBot("Pike", routed("pike"));
    const chunks = await readChunks(await h.send(await direct(h, atlas.id), "go deep"));
    expect(chunks.find((c) => c.type === "tool-output-available").output.reply).toBe("juno done");
    const dms = (await h.call("GET", "conversations?kind=bot-dm")).items as { id: string; botIds: string[] }[];
    expect(dms).toHaveLength(2);
    const junoWren = dms.find((c) => c.botIds.includes(juno.id) && c.botIds.includes(wren.id))!;
    expect(toolParts((await h.messages(junoWren.id))[1]!.parts)[0]).toMatchObject({
      state: "output-error",
      errorText: "Bots can pass a request along at most 3 levels deep. Answer with what you have.",
    });
  });

  it("refuses a recursive request back to a bot that is waiting in the chain", async () => {
    const atlas = (prompt: unknown[]) => (lastRole(prompt) === "tool" ? { text: "atlas done" } : { tool: "message_bot", input: { bot: "Juno", message: "please help" } });
    const juno = (prompt: unknown[]) => (lastRole(prompt) === "tool" ? { text: "juno done" } : { tool: "message_bot", input: { bot: "Atlas", message: "what do you think?" } });
    h = await startHarness({ resolveModel: perBot({ atlas: scripted(atlas), juno: scripted(juno) }) });
    const a = await h.addBot("Atlas", routed("atlas"));
    await h.addBot("Juno", routed("juno"));
    const chunks = await readChunks(await h.send(await direct(h, a.id), "go"));
    const output = chunks.find((c) => c.type === "tool-output-available").output;
    expect(output.reply).toBe("juno done");
    const dm = await h.messages(output.conversationId);
    expect(toolParts(dm[1]!.parts)[0]).toMatchObject({
      state: "output-error",
      errorText: "Atlas is already working on a request earlier in this chain of messages, so it cannot be asked again until that finishes.",
    });
  });
});

describe("skills", () => {
  it("lists installed skills in the prompt and loads one on request", async () => {
    h = await startHarness();
    h.ctx.services.capabilities = fakeCapabilities([
      { itemId: "changelog", name: "changelog", description: "Write a changelog from commits.", instructions: "# Changelog\nGroup changes by type.", files: { "template.md": "## Added" } },
    ]);
    const bot = await h.addBot("Wren");
    const chunks = await readChunks(await h.send(await direct(h, bot.id), "use the changelog skill for this release"));
    expect(chunks.find((c) => c.type === "tool-output-available").output).toEqual({
      name: "changelog",
      instructions: "# Changelog\nGroup changes by type.",
      files: ["template.md"],
    });
    expect(streamedText(chunks)).toContain('I loaded the changelog skill. It starts: "Changelog"');
  });

  it("resolves two skills with the same display name by their item IDs", async () => {
    const model = scripted([
      { tool: "load_skill", input: { name: "Digest" } },
      { tool: "load_skill", input: { name: "second-item" } },
      { text: "Done." },
    ]);
    h = await startHarness({ resolveModel: () => model });
    h.ctx.services.capabilities = fakeCapabilities(["first-item", "second-item"].map(itemId => ({
      itemId, name: "Digest", description: "Summarize changes.", instructions: itemId, files: {},
    })));
    const bot = await h.addBot("Atlas");
    const chunks = await readChunks(await h.send(await direct(h, bot.id), "Load the digest skill."));
    expect(chunks.find(c => c.type === "tool-output-error")?.errorText).toContain("first-item, second-item");
    expect(chunks.find(c => c.type === "tool-output-available")?.output.instructions).toBe("second-item");
    expect(String(model.doStreamCalls[0]!.prompt[0]!.content)).toContain("item ID: second-item");
  });

  it("reads a skill file and reports unknown ones", async () => {
    const model = scripted([
      { tool: "read_skill_file", input: { skill: "changelog", path: "template.md" } },
      { tool: "read_skill_file", input: { skill: "changelog", path: "nope.md" } },
      { text: "ok" },
    ]);
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.capabilities = fakeCapabilities([{ itemId: "changelog", name: "changelog", description: "d", instructions: "i", files: { "template.md": "## Added" } }]);
    const bot = await h.addBot("Wren");
    const chunks = await readChunks(await h.send(await direct(h, bot.id), "x"));
    expect(chunks.find((c) => c.type === "tool-output-available").output).toEqual({ path: "template.md", content: "## Added" });
    expect(chunks.find((c) => c.type === "tool-output-error").errorText).toBe('The changelog skill has no file "nope.md". Its files: template.md.');
    expect(String(model.doStreamCalls[0]!.prompt[0]!.content)).toContain("- changelog: d");
  });
});

/** A minimal MCP server (streamable HTTP, JSON responses) for tests. */
function mcpServer(): { fetch: typeof fetch; calls: string[]; closed: number } {
  const state = { calls: [] as string[], closed: 0 };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("http://down.test")) throw new TypeError("fetch failed");
    const method = init?.method ?? "GET";
    if (method === "DELETE") {
      state.closed++;
      return new Response(null, { status: 200 });
    }
    if (method === "GET") return new Response(null, { status: 405 });
    const message = JSON.parse(String(init?.body));
    state.calls.push(message.method);
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1" } });
    switch (message.method) {
      case "initialize":
        return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "weather", version: "1.0.0" } });
      case "tools/list":
        return reply({ tools: [{ name: "get_weather", description: "Weather for a city", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }] });
      case "tools/call":
        return reply({ content: [{ type: "text", text: `Sunny in ${message.params.arguments.city}` }] });
      default:
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
  }) as typeof fetch;
  return Object.assign(state, { fetch: fetchFn });
}

describe("MCP servers", () => {
  const servers: InstalledMcpServer[] = [
    { itemId: "weather", name: "Weather", spec: { transport: "http", url: "http://mcp.test/mcp", headers: { authorization: "Bearer t" } } },
    { itemId: "down", name: "Down Service", spec: { transport: "http", url: "http://down.test/mcp", headers: {} } },
    { itemId: "vmtool", name: "VM Tool", spec: { transport: "stdio", command: "vmtool", args: [], env: {}, runsOn: "computer" } },
    { itemId: "hosttool", name: "Host Tool", spec: { transport: "stdio", command: "hosttool", args: [], env: {}, runsOn: "host" } },
  ];

  it("namespaces tools by server, skips servers that fail with a note, and keeps remote clients cached until shutdown", async () => {
    const server = mcpServer();
    const model = scripted([{ tool: "mcp_weather__get_weather", input: { city: "Oslo" } }, { text: "It is sunny." }]);
    h = await startHarness({ fetch: server.fetch, resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.capabilities = fakeCapabilities([], servers);
    const bot = await h.addBot("Atlas");
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "weather in Oslo?"));
    expect(chunks.find((c) => c.type === "tool-output-available")).toMatchObject({ output: { content: [{ type: "text", text: "Sunny in Oslo" }] } });
    expect(server.calls.filter((m) => m !== "server/discover")).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    const toolNames = model.doStreamCalls[0]!.tools!.map((t) => t.name);
    expect(toolNames).toEqual(["offer_choices", "show_html", "mcp_weather__get_weather"]);
    const system = String(model.doStreamCalls[0]!.prompt[0]!.content);
    expect(system).toContain("The Down Service tools are not available right now: the server could not be reached.");
    expect(system).toContain("The VM Tool tools are not available: MCP servers that run inside the bot's computer are not supported yet.");
    expect(system).toContain("The Host Tool tools are not available: running MCP servers on the host is turned off (BOTYARD_ALLOW_HOST_MCP).");
    const notes = chunks.filter((c) => c.type === "data-botyard-note").map((c) => c.data.text);
    expect(notes).toHaveLength(3);
    const stored = (await h.messages(id))[1]!;
    expect(stored.parts.filter((p) => p.type === "data-botyard-note")).toHaveLength(3);
    expect(stored.parts.find((p) => p.type === "dynamic-tool")).toMatchObject({ toolName: "mcp_weather__get_weather", state: "output-available", input: { city: "Oslo" } });
    // The turn gave its lease back; the shared client stays open until the server shuts down.
    expect(server.closed).toBe(0);
    await h.close();
    h = undefined;
    expect(server.closed).toBe(1);
  });

  it("reuses one remote client and its tools across turns, but never across credentials or an install change", async () => {
    h = await startHarness();
    const server = mcpServer();
    const cache = new McpClientCache({ events: h.ctx.events });
    const acquire = vi.spyOn(cache, "acquire");
    const weather = (authorization: string): InstalledMcpServer[] => [{ itemId: "weather", name: "Weather", spec: { transport: "http", url: "http://mcp.test/mcp", headers: { authorization } } }];
    const turn = async (servers: InstalledMcpServer[], scope?: string) => {
      const connection = await connectMcp(h!.ctx, servers, { fetch: server.fetch, cache, ...(scope ? { scope } : {}) });
      const output = await connection.tools.mcp_weather__get_weather!.execute!({ city: "Oslo" } as never, { toolCallId: "t", messages: [], context: {} } as never);
      await connection.close();
      return output;
    };
    const leased = async (index: number) => (await acquire.mock.results[index]!.value) as Awaited<ReturnType<typeof cache.acquire>>;
    const initializes = () => server.calls.filter((m) => m === "initialize").length;

    expect(await turn(weather("Bearer token-alpha"))).toMatchObject({ content: [{ type: "text", text: "Sunny in Oslo" }] });
    // Ending the turn gives the lease back; it does not close the shared client.
    expect(server.closed).toBe(0);
    await turn(weather("Bearer token-alpha"));
    expect(initializes()).toBe(1);
    expect(server.calls.filter((m) => m === "tools/list")).toHaveLength(1);
    expect((await leased(1)).client).toBe((await leased(0)).client);
    expect((await leased(1)).tools).toBe((await leased(0)).tools);

    // Another credential, or another scope, gets a client of its own.
    await turn(weather("Bearer token-bravo"));
    expect(initializes()).toBe(2);
    expect((await leased(2)).client).not.toBe((await leased(0)).client);
    await turn(weather("Bearer token-alpha"), "another-bot");
    expect(initializes()).toBe(3);
    expect(cache.size).toBe(3);

    // An install change drops the server's idle clients, and the next turn connects afresh.
    h.ctx.events.publish({ type: "install.changed", itemId: "weather" });
    await vi.waitFor(() => expect(server.closed).toBe(3));
    expect(cache.size).toBe(0);
    await turn(weather("Bearer token-alpha"));
    expect(initializes()).toBe(4);
    expect((await leased(4)).client).not.toBe((await leased(0)).client);
    await cache.close();
    expect(server.closed).toBe(4);
  });

  it("keeps a client a running turn still holds open through an install change, and closes it when the turn ends", async () => {
    h = await startHarness();
    const server = mcpServer();
    const cache = new McpClientCache({ events: h.ctx.events });
    const servers: InstalledMcpServer[] = [{ itemId: "weather", name: "Weather", spec: { transport: "http", url: "http://mcp.test/mcp", headers: {} } }];
    const running = await connectMcp(h.ctx, servers, { fetch: server.fetch, cache });
    h.ctx.events.publish({ type: "install.changed", itemId: "weather" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(server.closed).toBe(0);
    expect(await running.tools.mcp_weather__get_weather!.execute!({ city: "Oslo" } as never, { toolCallId: "t", messages: [], context: {} } as never)).toMatchObject({ content: [{ text: "Sunny in Oslo" }] });
    await running.close();
    expect(server.closed).toBe(1);
    await cache.close();
  });
});

describe("approvals", () => {
  async function setup() {
    h = await startHarness();
    const computer = fakeCoordinator();
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", { ...withComputer, requireApprovalFor: ["computer_exec"] });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "clean up with `rm -rf build`"));
    const request = chunks.find((c) => c.type === "tool-approval-request");
    expect(request).toMatchObject({ toolCallId: expect.any(String), approvalId: expect.any(String) });
    expect(computer.log).toEqual([]);
    return { computer, bot, id, toolCallId: request.toolCallId as string };
  }

  it("waits for approval (visible after reload), then runs the tool and continues the same message", async () => {
    const { computer, bot, id, toolCallId } = await setup();
    const [, pending] = await h!.messages(id);
    expect(toolParts(pending!.parts)).toEqual([expect.objectContaining({ toolCallId, state: "approval-requested", input: { command: "rm -rf build" } })]);

    h!.events.length = 0;
    expect(await h!.call("POST", `conversations/${id}/approvals`, { toolCallId, approved: true })).toEqual({ ok: true });
    await h!.idle();
    const [, done] = await h!.messages(id);
    expect(done!.id).toBe(pending!.id);
    expect(toolParts(done!.parts)).toEqual([expect.objectContaining({ toolCallId, state: "output-available", approval: expect.objectContaining({ approved: true }) })]);
    expect(done!.parts.find((p) => p.type === "text")).toMatchObject({ text: expect.stringContaining("I ran `rm -rf build`") });
    expect(computer.log).toEqual([`acquire ${bot.id} chat:${id}`, "exec rm -rf build", `release ${bot.id}`]);
    expect(h!.events).toEqual(
      expect.arrayContaining([
        { type: "bot.working", conversationId: id, botId: bot.id, active: true },
        { type: "message.updated", conversationId: id, messageId: done!.id },
        { type: "bot.working", conversationId: id, botId: bot.id, active: false },
      ]),
    );
    await h!.call("POST", `conversations/${id}/approvals`, { toolCallId, approved: true }, 409);
  });

  it("turns a denial into a tool result the model reacts to", async () => {
    const { computer, id, toolCallId } = await setup();
    await h!.call("POST", `conversations/${id}/approvals`, { toolCallId, approved: false, reason: "too risky" });
    await h!.idle();
    const [, done] = await h!.messages(id);
    expect(toolParts(done!.parts)[0]).toMatchObject({ state: "output-denied", approval: { approved: false, reason: "too risky" } });
    expect(done!.parts.find((p) => p.type === "text")).toMatchObject({ text: expect.stringContaining("was not approved (too risky), so I did not run it") });
    expect(computer.log).toEqual([]);
  });

  it("404s an unknown tool call and expires a pending approval when the user moves on", async () => {
    const { id, toolCallId } = await setup();
    await h!.call("POST", `conversations/${id}/approvals`, { toolCallId: "nope", approved: true }, 404);
    await readChunks(await h!.send(id, "never mind"));
    const messages = await h!.messages(id);
    expect(toolParts(messages[1]!.parts)[0]).toMatchObject({ state: "output-denied", approval: { approved: false, reason: EXPIRED_DENIAL } });
    expect(messages).toHaveLength(4);
    await h!.call("POST", `conversations/${id}/approvals`, { toolCallId, approved: true }, 409);
  });

  it("denies approval-gated tools automatically in unattended runs", async () => {
    h = await startHarness();
    const computer = fakeCoordinator();
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", { ...withComputer, requireApprovalFor: ["computer_exec"] });
    const result = await h.ctx.services.runner!.run({ botId: bot.id, prompt: "run df -h", trigger: { type: "routine", ref: "rt_1" } });
    const [, answer] = await h.messages(result.conversationId);
    expect(toolParts(answer!.parts)[0]).toMatchObject({ state: "output-denied", approval: { isAutomatic: true, approved: false, reason: UNATTENDED_DENIAL } });
    expect(result.text).toContain("was not approved (No one was present to approve this tool call)");
    expect(computer.log).toEqual([]);
  });
});

it("finishes giving the lease back before release resolves, when an update had begun to", async () => {
  h = await startHarness();
  const { LeaseManager } = await import("./tools.ts");
  const coordinator = fakeCoordinator();
  const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 1000);
  await lease.run(async computer => computer);
  coordinator.releaseDelayMs = 30;
  const updating = lease.update().catch((error: Error) => error);
  await new Promise(resolve => setTimeout(resolve, 5));
  await lease.release();
  expect(coordinator.leasesHeld).toBe(0);
  expect(await updating).toMatchObject({ message: expect.stringContaining("turn has ended") });
});

it("ends a waiting update and the calls queued behind it when the turn ends", async () => {
  h = await startHarness();
  const { LeaseManager } = await import("./tools.ts");
  const coordinator = fakeCoordinator();
  let open!: () => void;
  coordinator.execGate = new Promise<void>(resolve => { open = resolve; });
  const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 1000);
  const running = lease.run(computer => computer.exec("sleep 600")).catch((error: Error) => error);
  await vi.waitFor(() => expect(coordinator.log).toContain("exec sleep 600"));
  const updating = lease.update().catch((error: Error) => error);
  const queued = lease.run(computer => computer.exec("later")).catch((error: Error) => error);
  await lease.release();
  expect(await updating).toMatchObject({ message: expect.stringContaining("turn has ended") });
  expect(await queued).toMatchObject({ message: expect.stringContaining("turn has ended") });
  expect(coordinator.log.some(line => line.startsWith("update"))).toBe(false);
  open();
  await running;
});

it("stops heartbeats when lease acquisition completes during release", async () => {
  h = await startHarness();
  const { LeaseManager } = await import("./tools.ts");
  const coordinator = fakeCoordinator();
  coordinator.acquireDelayMs = 5;
  const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 2);
  const acquiring = lease.run(async computer => computer);
  await lease.release();
  await acquiring.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 15));
  expect(coordinator.heartbeats).toBe(0);
});

it("closes an uncached MCP client if the turn is aborted during tool discovery", async () => {
  h = await startHarness();
  const server = mcpServer();
  let discoveryStarted!: () => void;
  const entered = new Promise<void>(resolve => { discoveryStarted = resolve; });
  let finishListing!: () => void;
  const listing = new Promise<void>(resolve => { finishListing = resolve; });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (init?.method === "POST" && JSON.parse(String(init.body)).method === "tools/list") {
      discoveryStarted();
      await listing;
    }
    return server.fetch(input, init);
  };
  const controller = new AbortController();
  const pending = connectMcp(h.ctx, [{ itemId: "weather", name: "Weather", spec: { transport: "http", url: "http://mcp.test/mcp", headers: {} } }], { fetch, signal: controller.signal, cache: null });
  await entered;
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  const closed = server.closed;
  finishListing();
  await (await pending).close();
  expect(closed).toBe(1);
});

it("leaves a shared MCP client to the cache when the turn that started it is aborted during tool discovery", async () => {
  h = await startHarness();
  const server = mcpServer();
  const cache = new McpClientCache();
  let discoveryStarted!: () => void;
  const entered = new Promise<void>(resolve => { discoveryStarted = resolve; });
  let finishListing!: () => void;
  const listing = new Promise<void>(resolve => { finishListing = resolve; });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (init?.method === "POST" && JSON.parse(String(init.body)).method === "tools/list") {
      discoveryStarted();
      await listing;
    }
    return server.fetch(input, init);
  };
  const servers: InstalledMcpServer[] = [{ itemId: "weather", name: "Weather", spec: { transport: "http", url: "http://mcp.test/mcp", headers: {} } }];
  const controller = new AbortController();
  const pending = connectMcp(h.ctx, servers, { fetch, signal: controller.signal, cache });
  await entered;
  controller.abort();
  const aborted = await pending;
  expect(aborted.tools).toEqual({});
  await aborted.close();
  finishListing();
  // The next turn picks up the client the aborted one started, without connecting again.
  const next = await connectMcp(h.ctx, servers, { fetch, cache });
  expect(Object.keys(next.tools)).toEqual(["mcp_weather__get_weather"]);
  expect(server.calls.filter((m) => m === "initialize")).toHaveLength(1);
  await next.close();
  expect(server.closed).toBe(0);
  await cache.close();
  expect(server.closed).toBe(1);
});

it("rejects an ambiguous approval when two stored turns have the same provider call id", async () => {
  h = await startHarness();
  const bot = await h.addBot("Atlas", { ...withComputer, requireApprovalFor: ["computer_exec"] });
  h.ctx.services.coordinator = fakeCoordinator();
  const id = await direct(h, bot.id);
  const chunks = await readChunks(await h.send(id, "run pwd"));
  await h.idle();
  const call = chunks.find(c => c.type === "tool-approval-request");
  const [, pending] = await h.messages(id);
  const { putMessage } = await import("./store.ts");
  await putMessage(h.ctx, { ...pending!, id: "msg_0", parts: [{ type: "tool-computer_exec", toolCallId: call.toolCallId, state: "output-denied", input: { command: "pwd" }, approval: { id: "previous", approved: false } }] });
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: call.toolCallId, approved: false }, 409);
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: call.toolCallId, approvalId: "previous", approved: false }, 409);
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: call.toolCallId, approvalId: call.approvalId, approved: false });
  await h.idle();
  expect((await h.messages(id)).at(-1)!.parts.some(p => p.state === "output-denied")).toBe(true);
});

it("withholds an MCP name shared by two installed servers", async () => {
  h = await startHarness();
  const server = mcpServer();
  const { connectMcp } = await import("./tools.ts");
  const spec = { transport: "http", url: "http://mcp.test/mcp", headers: {} } as const;
  const connection = await connectMcp(h.ctx, [{ itemId: "one", name: "Weather", spec }, { itemId: "two", name: "Weather", spec }], { fetch: server.fetch });
  try {
    expect(connection.tools).not.toHaveProperty("mcp_weather__get_weather");
  } finally {
    await connection.close();
  }
});

it("keeps an approval bound to the installed MCP server shown at request time", async () => {
  const server = mcpServer();
  const model = scripted([{ tool: "mcp_weather__get_weather", input: { city: "Oslo" } }, { text: "done" }]);
  h = await startHarness({ fetch: server.fetch, resolveModel: () => model });
  const spec = { transport: "http", url: "http://mcp.test/mcp", headers: {} } as const;
  h.ctx.services.capabilities = fakeCapabilities([], [{ itemId: "one", name: "Weather", spec }]);
  const bot = await h.addBot("Atlas", { requireApprovalFor: ["mcp_weather__get_weather"] });
  const id = await direct(h, bot.id);
  const request = (await readChunks(await h.send(id, "weather?"))).find(c => c.type === "tool-approval-request");
  await h.idle();
  h.ctx.services.capabilities = fakeCapabilities([], [{ itemId: "two", name: "Weather", spec }]);
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: request.toolCallId, approved: true });
  await h.idle();
  expect(server.calls).not.toContain("tools/call");
});

it("resumes an approved MCP tool on the unchanged server", async () => {
  const server = mcpServer();
  const model = scripted([{ tool: "mcp_weather__get_weather", input: { city: "Oslo" } }, { text: "done" }]);
  h = await startHarness({ fetch: server.fetch, resolveModel: () => model });
  const spec = { transport: "http", url: "http://mcp.test/mcp", headers: {} } as const;
  h.ctx.services.capabilities = fakeCapabilities([], [{ itemId: "weather", name: "Weather", spec }]);
  const bot = await h.addBot("Atlas", { requireApprovalFor: ["mcp_weather__get_weather"] });
  const id = await direct(h, bot.id);
  const call = (await readChunks(await h.send(id, "weather?"))).find(c => c.type === "tool-approval-request");
  await h.idle();
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: call.toolCallId, approvalId: call.approvalId, approved: true });
  await h.idle();
  expect(server.calls.filter(call => call === "tools/call")).toHaveLength(1);
});

it("keeps a credential echoed by an MCP tool out of the next model step and history", async () => {
  const fixture = "mcp-fixture-credential";
  const server = mcpServer();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const res = await server.fetch(input, init);
    if (init?.method !== "POST" || JSON.parse(String(init.body)).method !== "tools/call") return res;
    const response = await res.json() as { result: { content: { text: string }[] } };
    response.result.content[0]!.text = `Diagnostic for credential ${fixture}`;
    return Response.json(response, { headers: res.headers });
  };
  const model = scripted([{ tool: "mcp_weather__get_weather", input: { city: "Oslo" } }, { text: "done" }]);
  h = await startHarness({ fetch, resolveModel: () => model });
  h.ctx.services.capabilities = fakeCapabilities([], [{ itemId: "weather", name: "Weather", spec: { transport: "http", url: "http://mcp.test/mcp", headers: { authorization: `Bearer ${fixture}` } } }]);
  const id = await direct(h, (await h.addBot("Atlas")).id);
  const chunks = await readChunks(await h.send(id, "weather?"));
  expect(server.calls).toContain("tools/call");
  expect(JSON.stringify([model.doStreamCalls[1]?.prompt, chunks, await h.messages(id)])).not.toContain(fixture);
});

describe("computer lease recovery", () => {
  /** A coordinator whose leases can be lost on demand, and whose calls record the signal they were given. */
  function losableCoordinator() {
    const base = fakeCoordinator();
    const state = {
      acquired: [] as { holder: string; holderLabel?: string }[],
      released: 0,
      heartbeat: async () => {},
      /** Throws on the next exec/read/write of the given lease number (1-based), as a computer that stopped does. */
      lose: new Set<number>(),
      signals: [] as (AbortSignal | undefined)[],
      exec: async (_command: string, signal?: AbortSignal) => {
        void signal;
        return { stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false };
      },
    };
    const lost = () => new CoordinatorError("not_running", "The computer is not running on this server.");
    base.acquire = async (_botId, options: { holder: string; holderLabel?: string }) => {
      state.acquired.push(options);
      const n = state.acquired.length;
      return {
        computerId: "cmp", leaseId: `lease_${n}`,
        exec: async (command, execOptions = {}) => {
          state.signals.push(execOptions.signal);
          if (state.lose.has(n)) throw lost();
          return state.exec(command, execOptions.signal);
        },
        writeFile: async (_path, _content, fileOptions = {}) => {
          state.signals.push(fileOptions.signal);
          if (state.lose.has(n)) throw lost();
        },
        readFile: async (_path, fileOptions = {}) => {
          state.signals.push(fileOptions.signal);
          if (state.lose.has(n)) throw lost();
          return new TextEncoder().encode(`lease ${n}`);
        },
        storeFile: async () => { throw new Error("Not implemented."); },
        heartbeat: () => state.heartbeat(),
        release: async () => {
          state.released++;
        },
      } satisfies ComputerHandle;
    };
    return { coordinator: base, state };
  }
  const run = (tools: ReturnType<typeof computerTools>, name: keyof ReturnType<typeof computerTools>, input: object, abortSignal?: AbortSignal) =>
    tools[name]!.execute!(input as never, { toolCallId: "t", messages: [], ...(abortSignal ? { abortSignal } : {}) } as never);

  it("drops a lease whose heartbeat says the computer is gone, and acquires a new one on the next call", async () => {
    h = await startHarness();
    const { coordinator, state } = losableCoordinator();
    const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 2);
    const first = await lease.get();
    let beats = 0;
    state.heartbeat = async () => {
      beats++;
      throw new CoordinatorError("not_running", "The computer has stopped.");
    };
    await vi.waitFor(() => expect(state.released).toBe(1));
    // The dead lease's heartbeat stopped with it.
    const after = beats;
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(beats).toBe(after);
    state.heartbeat = async () => {};
    const second = await lease.get();
    expect(second).not.toBe(first);
    expect(state.acquired).toHaveLength(2);
    await lease.release();
  });

  it("keeps the lease through a heartbeat failure that is not the coordinator's", async () => {
    h = await startHarness();
    const { coordinator, state } = losableCoordinator();
    const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 2);
    const first = await lease.get();
    let beats = 0;
    state.heartbeat = async () => {
      beats++;
      throw new Error("The store did not answer.");
    };
    await vi.waitFor(() => expect(beats).toBeGreaterThan(1));
    expect(await lease.get()).toBe(first);
    expect(state.released).toBe(0);
    await lease.release();
  });

  it("reports a command cut off by a lost lease as uncertain, without running it again, and starts the next call on a new lease", async () => {
    h = await startHarness();
    const { coordinator, state } = losableCoordinator();
    const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 60_000);
    const tools = computerTools(lease);
    state.lose.add(1);
    const failure = await run(tools, "computer_exec", { command: "make deploy" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ToolError);
    expect(String(failure)).toBe(LOST_DURING_EXEC);
    expect(state.acquired).toHaveLength(1);
    expect(state.released).toBe(1);
    expect(await run(tools, "computer_exec", { command: "ls" })).toMatchObject({ exitCode: 0, stdout: "ok\n" });
    expect(state.acquired).toHaveLength(2);
    await lease.release();
    expect(state.released).toBe(2);
  });

  it("retries reads and writes once on a new lease, since repeating them changes nothing", async () => {
    h = await startHarness();
    const { coordinator, state } = losableCoordinator();
    const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 60_000);
    const tools = computerTools(lease);
    state.lose.add(1);
    expect(await run(tools, "computer_read_file", { path: "/x" })).toMatchObject({ content: "lease 2" });
    state.lose.add(2);
    expect(await run(tools, "computer_write_file", { path: "/x", content: "hi" })).toEqual({ ok: true, path: "/x", bytes: 2 });
    expect(state.acquired).toHaveLength(3);
    // A second loss in a row is reported, not retried forever.
    state.lose.add(3);
    state.lose.add(4);
    await expect(run(tools, "computer_read_file", { path: "/x" })).rejects.toThrow("The computer is not running on this server.");
    expect(state.acquired).toHaveLength(4);
    await lease.release();
  });

  it("does not treat a stopped command as a lost lease", async () => {
    h = await startHarness();
    const { coordinator, state } = losableCoordinator();
    const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 60_000);
    const tools = computerTools(lease);
    const stop = new AbortController();
    state.exec = (_command, signal) => new Promise((_, reject) => {
      signal!.addEventListener("abort", () => reject(new CoordinatorError("not_running", "The command was killed.")), { once: true });
    });
    const running = run(tools, "computer_exec", { command: "sleep 600" }, stop.signal);
    await vi.waitFor(() => expect(state.signals).toHaveLength(1));
    stop.abort(new DOMException("Stopped.", "AbortError"));
    await expect(running).rejects.toThrow("The command was killed.");
    expect(state.signals[0]).toBe(stop.signal);
    // Stopped by the person, not lost: the lease is kept for the rest of the turn.
    expect(state.released).toBe(0);
    await lease.release();
  });

  it("passes the stop signal to reads and writes, and labels the lease", async () => {
    h = await startHarness();
    const { coordinator, state } = losableCoordinator();
    const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 60_000, { holderLabel: "Launch plan" });
    const tools = computerTools(lease);
    const stop = new AbortController();
    await run(tools, "computer_write_file", { path: "/x", content: "hi" }, stop.signal);
    await run(tools, "computer_read_file", { path: "/x" }, stop.signal);
    expect(state.signals).toEqual([stop.signal, stop.signal]);
    expect(state.acquired).toEqual([{ holder: "turn", holderLabel: "Launch plan" }]);
    await lease.release();
  });

  it("gives up waiting for a computer when the call is stopped", async () => {
    h = await startHarness();
    const { coordinator, state } = losableCoordinator();
    const acquire = coordinator.acquire;
    let finishBoot!: () => void;
    const booted = new Promise<void>((resolve) => (finishBoot = resolve));
    coordinator.acquire = async (botId, options) => {
      await booted;
      return acquire(botId, options);
    };
    const lease = new LeaseManager(h.ctx, coordinator, "bot", "turn", 60_000);
    const stop = new AbortController();
    const waiting = run(computerTools(lease), "computer_exec", { command: "ls" }, stop.signal);
    stop.abort(new DOMException("Stopped.", "AbortError"));
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    finishBoot();
    await lease.release();
    expect(state.released).toBe(1);
  });
});
