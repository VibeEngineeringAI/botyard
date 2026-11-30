import { afterEach, expect, it } from "vitest";
import { keys, type Bot, type Viewer } from "@botyard/core";
import queue from "../queue/index.ts";
import { createMarketplaceModule } from "../marketplace/index.ts";
import routines from "../routines/index.ts";
import webhooks from "../webhooks/index.ts";
import { creationTools } from "./creation.ts";
import type { ChatOptions } from "./engine.ts";
import { readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";

let h: Harness;
afterEach(async () => { await h?.close(); });

/** A public address for every name, so no test touches the network. */
const marketplace = () => createMarketplaceModule({ resolve: async () => ["93.184.216.34"], refreshOnStartup: false });

async function setup(options: ChatOptions = {}, env: Record<string, string> = {}) {
  h = await startHarness(options, env, undefined, [queue, marketplace(), routines, webhooks]);
  const alice = await h.addUser("alice");
  const bot = await h.addBot("Atlas", { createdBy: alice.userId });
  async function direct(viewer: Viewer) {
    return (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, viewer)).id as string;
  }
  return { alice, bot, direct };
}

function run(bot: Bot, viewer: Viewer, name: string, input: unknown) {
  const tool = creationTools(h.ctx, bot, viewer)[name];
  if (!tool?.execute) throw new Error(`no ${name} tool`);
  return tool.execute(input as never, { toolCallId: name, messages: [], context: {} }) as Promise<any>;
}

const ferrofin = { name: "Ferrofin", description: "Media server: libraries, items and playback.", url: "https://media.example.net/mcp" };

it("connects a tool server after approval, installs it on the bot and keeps it removable", async () => {
  const model = scripted([{ tool: "register_mcp_server", input: ferrofin }, { text: "Done." }]);
  const { alice, bot, direct } = await setup({ resolveModel: () => model });
  const id = await direct(alice);
  const chunks = await readChunks(await h.send(id, "Connect my Ferrofin server at https://media.example.net/mcp", {}, alice));
  const request = chunks.find((chunk) => chunk.type === "tool-approval-request");
  expect(request?.reason).toContain("media.example.net");
  expect((await h.ctx.services.capabilities!.forBot(bot.id)).mcpServers).toEqual([]);

  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: request.toolCallId, approved: true }, 200, alice);
  await h.idle();
  const output = (await h.messages(id, alice)).flatMap((m) => m.parts).find((part) => part.type === "tool-register_mcp_server")?.output as { id: string };
  expect(output).toMatchObject({ name: "Ferrofin", created: true, outcome: "installed", page: expect.stringMatching(/^\/marketplace\/bot-mcp-/) });

  const servers = (await h.ctx.services.capabilities!.forBot(bot.id)).mcpServers;
  expect(servers).toEqual([{ itemId: output.id, name: "Ferrofin", spec: { transport: "http", url: ferrofin.url, headers: {} } }]);
  const bob = await h.addUser("bob");
  const listed = (await h.call("GET", "marketplace/items?type=mcp", undefined, 200, bob)).items.find((item: { id: string }) => item.id === output.id);
  expect(listed).toMatchObject({ source: "workspace:chat", publisher: "Atlas", installedOn: [bot.id] });

  // Installed: nobody can remove the listing; once uninstalled only its creator (or an admin) can.
  expect((await h.call("GET", `marketplace/items/${output.id}`, undefined, 200, alice)).custom).toMatchObject({ createdBy: alice.userId, botId: bot.id, removable: false });
  await h.call("DELETE", `marketplace/items/${output.id}`, undefined, 409, alice);
  await h.call("DELETE", `installs/${output.id}`, undefined, 200, alice);
  expect((await h.call("GET", `marketplace/items/${output.id}`, undefined, 200, alice)).custom.removable).toBe(true);
  expect((await h.call("GET", `marketplace/items/${output.id}`, undefined, 200, bob)).custom.removable).toBe(false);
  await h.call("DELETE", `marketplace/items/${output.id}`, undefined, 403, bob);
  await h.call("DELETE", `marketplace/items/${output.id}`, undefined, 200, alice);
  await h.call("GET", `marketplace/items/${output.id}`, undefined, 404, alice);
  await h.call("DELETE", "marketplace/items/github-mcp", undefined, 404, alice);
});

it("never takes a key in chat: a server that needs one waits for its Marketplace page", async () => {
  const { alice, bot } = await setup();
  const input = { ...ferrofin, auth: { scheme: "bearer", label: "Ferrofin API key" } };
  const result = await run(bot, alice, "register_mcp_server", input);
  expect(result).toMatchObject({ created: true, outcome: "needs_secrets", secrets: [{ name: "API_KEY", label: "Ferrofin API key" }] });
  expect(result.message).toContain("Marketplace page");
  expect(await h.ctx.docs.get(keys.workspace, keys.install(result.id))).toBeNull();

  const detail = await h.call("GET", `marketplace/items/${result.id}`, undefined, 200, alice);
  expect(detail.mcp.headers).toEqual({ Authorization: "Bearer ${API_KEY}" });
  await h.call("PUT", `installs/${result.id}`, { botIds: [bot.id], secrets: { API_KEY: "s3cret-key" } }, 200, alice);
  expect((await h.ctx.services.capabilities!.forBot(bot.id)).mcpServers[0]?.spec).toMatchObject({ headers: { Authorization: "Bearer s3cret-key" } });

  // Asking again (a retry after approval) finds the same server, now installed.
  expect(await run(bot, alice, "register_mcp_server", input)).toMatchObject({ id: result.id, created: false, outcome: "already_installed" });
  await expect(run(bot, alice, "register_mcp_server", { ...input, url: "https://other.example.net/mcp" })).rejects.toThrow(/different settings/);
  await expect(run(bot, alice, "register_mcp_server", { ...input, name: "X", auth: { header: "Host", scheme: "plain", label: "Key" } })).rejects.toThrow(/Host header/);
  for (const url of [
    "https://user:pw@media.example.net/mcp",
    "https://media.example.net/mcp?api_key=sk-live-abc",
    "https://media.example.net/mcp#k",
    "https://mcp.example.net/s/9f8a7b6c5d4e3f2a1b0c/mcp",
    "https://mcp.example.net/token/mcp",
  ]) {
    await expect(run(bot, alice, "register_mcp_server", { ...ferrofin, name: "Y", url }), url).rejects.toThrow(/shown to everyone in the workspace/);
  }
  expect((await h.call("GET", "marketplace/items?type=mcp", undefined, 200, alice)).items.filter((i: { source: string }) => i.source === "workspace:chat")).toHaveLength(1);
});

it("refuses a private address before asking, unless an admin allowed it", async () => {
  const lan = { ...ferrofin, url: "http://192.168.1.20:8096/mcp" };
  const model = scripted([{ tool: "register_mcp_server", input: lan }, { text: "I can't add it." }]);
  const { alice, bot, direct } = await setup({ resolveModel: () => model });
  const id = await direct(alice);
  const chunks = await readChunks(await h.send(id, "Connect http://192.168.1.20:8096/mcp", {}, alice));
  // Refused by the server itself: the person is never asked.
  expect(chunks.find((chunk) => chunk.type === "tool-approval-request")?.isAutomatic).toBe(true);
  expect(chunks.some((chunk) => chunk.type === "tool-output-denied")).toBe(true);
  const part = (await h.messages(id, alice)).flatMap((m) => m.parts).find((p) => p.type === "tool-register_mcp_server");
  expect(JSON.stringify(part)).toContain("BOTYARD_MCP_ALLOW");
  expect((await h.call("GET", "marketplace/items?type=mcp", undefined, 200, alice)).items.some((i: { source: string }) => i.source === "workspace:chat")).toBe(false);
  await expect(run(bot, alice, "register_mcp_server", lan)).rejects.toThrow(/BOTYARD_MCP_ALLOW/);
  await h.close();

  await setup({}, { BOTYARD_MCP_ALLOW: "192.168.1.0/24" });
  const admitted = await h.addBot("Juno", { createdBy: "alice" });
  expect(await run(admitted, { userId: "alice", role: "member", name: "alice", email: "alice@example.com", via: "session" }, "register_mcp_server", lan))
    .toMatchObject({ outcome: "installed" });
});

it("finds and installs catalog items, and reports what needs a key or cannot run here", async () => {
  const { alice, bot } = await setup();
  const found = await run(bot, alice, "find_marketplace_items", { query: "github" });
  expect(found.items).toContainEqual(expect.objectContaining({ id: "github-mcp", onThisBot: false, needsSecrets: [expect.any(String)] }));

  expect(await run(bot, alice, "install_marketplace_item", { item: "Pull request review" })).toMatchObject({ id: "pr-review", outcome: "installed" });
  expect(await run(bot, alice, "install_marketplace_item", { item: "pr-review" })).toMatchObject({ outcome: "already_installed" });
  expect((await h.ctx.services.capabilities!.forBot(bot.id)).skills.map((s) => s.itemId)).toEqual(["pr-review"]);

  const github = await run(bot, alice, "install_marketplace_item", { item: "github-mcp" });
  expect(github).toMatchObject({ outcome: "needs_secrets", page: "/marketplace/github-mcp" });
  expect(await h.ctx.docs.get(keys.workspace, keys.install("github-mcp"))).toBeNull();

  const time = await run(bot, alice, "install_marketplace_item", { item: "time-mcp" });
  expect(time).toMatchObject({ outcome: "installed" });
  expect(time.message).toContain("computers turned off");

  // With a coordinator and a bot whose computer is enabled, computer MCP servers are immediately usable.
  const { fakeCoordinator } = await import("./test-helpers.ts");
  h.ctx.services.coordinator = fakeCoordinator();
  const offBot = await h.addBot("Bramble", { createdBy: alice.userId });
  const offResult = await run(offBot, alice, "install_marketplace_item", { item: "fetch-mcp" });
  expect(offResult).toMatchObject({ outcome: "installed" });
  expect(offResult.message).toContain("computer is turned off");

  const { ComputerSpec } = await import("@botyard/core");
  const onBot = await h.addBot("Clover", { createdBy: alice.userId, computer: ComputerSpec.parse({ enabled: true }) });
  const onResult = await run(onBot, alice, "install_marketplace_item", { item: "git-mcp" });
  expect(onResult).toMatchObject({ outcome: "installed" });
  expect(onResult.message).toContain("Its tools are available from the next message.");

  await expect(run(bot, alice, "install_marketplace_item", { item: "no such thing" })).rejects.toThrow(/no Marketplace item/);

  // Adding a bot to someone else's install follows the install rules: a member cannot change it.
  const bob = await h.addUser("bob");
  const bobs = await h.addBot("Pike", { createdBy: bob.userId });
  await expect(run(bobs, bob, "install_marketplace_item", { item: "pr-review" })).rejects.toThrow(/Someone else installed Pull request review/);
  expect((await h.ctx.docs.get<{ botIds: string[] }>(keys.workspace, keys.install("pr-review")))!.data.botIds).toEqual([bot.id]);
});

it("adds bots from the record as it is when saving, so concurrent additions all stay", async () => {
  const { alice, bot } = await setup();
  const others = await Promise.all(["Juno", "Wren", "Pike"].map((name) => h.addBot(name, { createdBy: alice.userId })));
  const results = await Promise.all([bot, ...others].map((b) => run(b, alice, "install_marketplace_item", { item: "pr-review" })));
  expect(results.map((r) => r.outcome)).toEqual(["installed", "installed", "installed", "installed"]);
  const record = await h.ctx.docs.get<{ botIds: string[] }>(keys.workspace, keys.install("pr-review"));
  expect(record!.data.botIds).toEqual([bot, ...others].map((b) => b.id).sort());
});

it("adds a bot to a bot-created skill without renewing assignments that lapsed", async () => {
  const { alice, bot } = await setup();
  const skill = await run(bot, alice, "create_skill", { name: "Triage", description: "Sort tickets.", instructions: "Sort tickets by urgency." });
  const carol = await h.addUser("carol");
  const carols = await h.addBot("Carolbot", { createdBy: carol.userId });
  // Someone who was an admin once put it on Carol's bot, and is a member now: that assignment no longer holds.
  await h.addUser("former", "member");
  const doc = (await h.ctx.docs.get<{ botIds: string[]; assignedBy: Record<string, string> }>(keys.workspace, keys.install(skill.id)))!;
  await h.ctx.docs.put(keys.workspace, doc.sk, { ...doc.data, botIds: [...doc.data.botIds, carols.id], assignedBy: { ...doc.data.assignedBy, [carols.id]: "former" } }, { condition: { version: doc.version } });
  expect((await h.ctx.services.capabilities!.forBot(carols.id)).skills).toEqual([]);

  const second = await h.addBot("Juno", { createdBy: alice.userId });
  expect(await run(second, alice, "install_marketplace_item", { item: skill.id })).toMatchObject({ outcome: "installed" });
  const after = (await h.ctx.docs.get<{ assignedBy: Record<string, string> }>(keys.workspace, keys.install(skill.id)))!.data;
  expect(after.assignedBy).toMatchObject({ [carols.id]: "former", [second.id]: alice.userId });
  expect((await h.ctx.services.capabilities!.forBot(carols.id)).skills).toEqual([]);
  expect((await h.ctx.services.capabilities!.forBot(second.id)).skills.map((s) => s.itemId)).toEqual([skill.id]);
  expect(await run(second, alice, "install_marketplace_item", { item: skill.id })).toMatchObject({ outcome: "already_installed" });
});

it("lists what is set up for the bot, as far as the person may see", async () => {
  const { alice, bot } = await setup();
  await run(bot, alice, "register_mcp_server", ferrofin);
  await run(bot, alice, "create_routine", { name: "Daily", prompt: "Report.", cron: "0 9 * * *", timezone: "UTC" });
  const hook = await run(bot, alice, "create_webhook", { name: "Deploys", prompt: "{{payload}}" });
  expect(hook.url).toMatch(new RegExp(`/hooks/${hook.id}$`));

  const listed = await run(bot, alice, "list_integrations", {});
  expect(listed.mcpServers).toEqual([{ itemId: expect.stringMatching(/^bot-mcp-/), name: "Ferrofin", address: "media.example.net" }]);
  expect(listed.routines).toEqual([expect.objectContaining({ name: "Daily", enabled: true, schedule: expect.any(String), page: expect.stringMatching(/^\/routines\//) })]);
  expect(listed.webhooks).toEqual([{ id: hook.id, name: "Deploys", enabled: true, url: hook.url, page: `/webhooks/${hook.id}` }]);

  const admin = await h.addUser("root", "admin");
  const bob = await h.addUser("bob");
  expect((await run(bot, admin, "list_integrations", {})).routines).toHaveLength(1);
  // Bob does not manage Atlas, so he never gets these tools in chat; the listing itself still hides alice's automations.
  const other = await run(bot, bob, "list_integrations", {});
  expect(other.routines).toEqual([]);
  expect(other.webhooks).toEqual([]);
});
