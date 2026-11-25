import { afterEach, describe, expect, it } from "vitest";
import { ComputerSpec, type InstalledMcpServer, type ModelRef } from "@botyard/core";
import { UNATTENDED_DENIAL, EXPIRED_DENIAL } from "./engine.ts";
import type { LanguageModelV4 } from "./router.ts";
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

  it("aborts the turn when the client disconnects, stores the partial answer and releases the lease", async () => {
    h = await startHarness();
    const computer = fakeCoordinator();
    let finishExec!: () => void;
    computer.exec = () => new Promise((resolve) => (finishExec = () => resolve({ stdout: "late", stderr: "", exitCode: 0, timedOut: false })));
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes("tool-input-available")) seen += new TextDecoder().decode((await reader.read()).value);
    await new Promise((r) => setTimeout(r, 10));
    await reader.cancel();
    await h.idle();
    finishExec();
    expect(computer.leasesHeld).toBe(0);
    const answer = (await h.messages(id))[1]!;
    expect(answer.parts.at(-1)).toMatchObject({ type: "data-botyard-status", data: { incomplete: true, reason: "aborted" } });
    expect(toolParts(answer.parts)[0]).toMatchObject({ type: "tool-computer_exec", input: { command: "sleep 100" } });
    // The conversation is free again.
    expect((await h.send(id, "hello")).status).toBe(200);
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

  it("namespaces tools by server, skips servers that fail with a note, and closes clients after the turn", async () => {
    const server = mcpServer();
    const model = scripted([{ tool: "mcp_weather__get_weather", input: { city: "Oslo" } }, { text: "It is sunny." }]);
    h = await startHarness({ fetch: server.fetch, resolveModel: () => model as LanguageModelV4 });
    h.ctx.services.capabilities = fakeCapabilities([], servers);
    const bot = await h.addBot("Atlas");
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "weather in Oslo?"));
    expect(chunks.find((c) => c.type === "tool-output-available")).toMatchObject({ output: { content: [{ type: "text", text: "Sunny in Oslo" }] } });
    expect(server.calls.filter((m) => m !== "server/discover")).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(server.closed).toBe(1);
    const toolNames = model.doStreamCalls[0]!.tools!.map((t) => t.name);
    expect(toolNames).toEqual(["mcp_weather__get_weather"]);
    const system = String(model.doStreamCalls[0]!.prompt[0]!.content);
    expect(system).toContain("The Down Service tools are not available right now: the server could not be reached.");
    expect(system).toContain("The VM Tool tools are not available: MCP servers that run inside the bot's computer are not supported yet.");
    expect(system).toContain("The Host Tool tools are not available: running MCP servers on the host is turned off (BOTYARD_ALLOW_HOST_MCP).");
    const notes = chunks.filter((c) => c.type === "data-botyard-note").map((c) => c.data.text);
    expect(notes).toHaveLength(3);
    const stored = (await h.messages(id))[1]!;
    expect(stored.parts.filter((p) => p.type === "data-botyard-note")).toHaveLength(3);
    expect(stored.parts.find((p) => p.type === "dynamic-tool")).toMatchObject({ toolName: "mcp_weather__get_weather", state: "output-available", input: { city: "Oslo" } });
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
        { type: "message.created", conversationId: id, messageId: done!.id },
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
