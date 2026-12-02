import { createHmac } from "node:crypto";
import { secretAad } from "../../lib/secret-rotation.ts";
import { afterEach, expect, it, vi } from "vitest";
import { keys, type Viewer } from "@botyard/core";
import queue from "../queue/index.ts";
import marketplace from "../marketplace/index.ts";
import routines from "../routines/index.ts";
import webhooks from "../webhooks/index.ts";
import { getConversation } from "./store.ts";
import { webhookRunTool } from "./webhook-run-tool.ts";
import { creationTools } from "./creation.ts";
import type { ChatOptions } from "./engine.ts";
import { readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";

let h: Harness;
afterEach(async () => { await h?.close(); });
async function setup(options: ChatOptions = {}) {
  h = await startHarness(options, {}, undefined, [queue, marketplace, routines, webhooks]);
  const alice = await h.addUser("alice");
  const bot = await h.addBot("Atlas", { createdBy: alice.userId });
  async function direct(viewer: Viewer) {
    return (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, viewer)).id as string;
  }
  return { alice, bot, direct };
}

it("publishes a skill after approval, loads it on the next turn, and supports uninstall", async () => {
  const { alice, bot, direct } = await setup();
  const id = await direct(alice);
  const chunks = await readChunks(await h.send(id, 'create a skill "Triage": Sort tickets by urgency.', {}, alice));
  const approval = chunks.find(c => c.type === "tool-approval-request");
  expect(approval).toBeDefined();
  const listing = () => h.call("GET", "marketplace/items?q=Triage", undefined, 200, alice);
  expect((await listing()).items.some((i: { publisher: string }) => i.publisher === bot.name)).toBe(false);
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: approval.toolCallId, approved: true }, 200, alice);
  await h.idle();
  const item = (await listing()).items.find((i: { publisher: string }) => i.publisher === bot.name);
  expect(item).toMatchObject({ name: "Triage", installedOn: [bot.id], source: "workspace:bots" });
  const bob = await h.addUser("bob");
  const detail = await h.call("GET", `marketplace/items/${item.id}`, undefined, 200, bob);
  expect(detail.skill.files[0].content).toContain("Sort tickets by urgency.");
  expect(detail.install.installedBy).toBe(alice.userId);
  const loaded = await readChunks(await h.send(id, "use the Triage skill", {}, alice));
  expect(loaded.find(c => c.type === "tool-output-available").output.instructions).toBe("Sort tickets by urgency.");
  await h.call("PUT", `installs/${item.id}`, { botIds: [bot.id] }, 200, alice);
  await h.call("DELETE", `installs/${item.id}`, undefined, 403, bob);
  await h.call("DELETE", `installs/${item.id}`, undefined, 200, alice);
  await h.call("GET", `marketplace/items/${item.id}`, undefined, 404, alice);
  expect((await h.ctx.services.capabilities!.forBot(bot.id)).skills).toHaveLength(0);
});

it("creates visible owner-scoped automations and keeps webhook secrets out of chat", async () => {
  const { alice, bot, direct } = await setup();
  const bob = await h.addUser("bob");
  const id = await direct(alice);
  const publish = vi.spyOn(h.ctx.events, "publish");
  for (const kind of ["routine", "webhook"]) {
    const message = `create a ${kind} "Status": Report status.`;
    const result = (await readChunks(await h.send(id, message, {}, alice))).find(c => c.type === "tool-output-available").output;
    expect(result).toEqual({ created: true, id: expect.any(String), name: "Status", ...(kind === "webhook" ? { url: expect.stringContaining("/hooks/"), page: expect.stringContaining("/webhooks/") } : {}) });
    const retry = (await readChunks(await h.send(id, message, {}, alice))).find(c => c.type === "tool-output-available").output;
    expect(retry).toEqual({ ...result, created: false });
    const { items } = await h.call("GET", kind + "s", undefined, 200, alice);
    expect(items).toHaveLength(1);
    expect(publish).toHaveBeenCalledWith(kind === "webhook"
      ? { type: "webhook.changed", endpointId: result.id }
      : { type: "routine.changed", routineId: result.id });
    const integrations = await creationTools(h.ctx, bot, alice).list_integrations!.execute!(
      {}, { toolCallId: "list", messages: [], context: {} },
    ) as { routines: { id: string }[]; webhooks: { id: string }[] };
    expect(integrations[kind === "webhook" ? "webhooks" : "routines"]).toContainEqual(expect.objectContaining({ id: result.id }));
    expect(items[0]).toMatchObject({ id: result.id, createdBy: alice.userId, enabled: true });
    expect((await h.call("GET", kind + "s", undefined, 200, bob)).items).toEqual([]);
    if (kind === "routine") {
      expect(items[0].botId).toBe(bot.id);
      const run = await h.call("POST", `routines/${result.id}/run`, undefined, 202, alice);
      await h.ctx.services.queue!.drain("routines");
      expect((await h.ctx.services.routines!.waitFor(result.id, run.id)).status).toBe("succeeded");
    } else {
      expect(items[0]).toMatchObject({ signature: { scheme: "hmac-sha256" }, target: { type: "bot", botId: bot.id }, hasSecret: true });
      const raw = await h.ctx.docs.get<{ secretEnc: string }>(keys.workspace, keys.hook(result.id));
      expect(raw!.data).toMatchObject({ createdBy: alice.userId, target: { type: "bot", botId: bot.id } });
      expect(JSON.stringify(integrations)).not.toContain(raw!.data.secretEnc);
      expect(JSON.stringify(items)).not.toContain(raw!.data.secretEnc);
      const history = JSON.stringify(await h.messages(id, alice));
      expect(history).not.toContain(raw!.data.secretEnc);
      expect(history).not.toContain(h.ctx.secrets.decrypt(raw!.data.secretEnc, { aad: secretAad.webhook(result.id) }));
      expect((await h.app.request("/hooks/" + result.id, { method: "POST", body: "{}" })).status).toBe(401);
      const { secret } = await h.call("POST", `webhooks/${result.id}/rotate-secret`, undefined, 200, alice);
      const signature = createHmac("sha256", secret).update("{}").digest("hex");
      const response = await h.app.request("/hooks/" + result.id, { method: "POST", headers: { "x-signature": signature }, body: "{}" });
      expect(response.status).toBe(202);
      await h.ctx.services.queue!.drain("webhooks");
      const deliveries = await h.call("GET", `webhooks/${result.id}/deliveries`, undefined, 200, alice);
      const delivery = deliveries.items[0];
      expect(delivery.status).toBe("processed");
      const messages = await h.messages(id, alice);
      const report = messages.filter(m => m.meta.trigger === "webhook-result:" + delivery.id);
      expect(report).toHaveLength(1);
      expect(report[0]!.parts[0]?.text).toContain(delivery.result.summary);
      const chat = (await getConversation(h.ctx, id))!;
      const read = webhookRunTool(h.ctx, chat, bot.id, alice, messages).read_webhook_run!.execute!;
      const options = { toolCallId: "read", messages: [], context: {} };
      await expect(read({ conversationId: delivery.result.conversationId } as never, options)).resolves.toHaveProperty("text");
      await expect(read({ conversationId: id } as never, options)).rejects.toThrow("unavailable");
      expect(webhookRunTool(h.ctx, chat, bot.id, bob, messages)).toEqual({});
    }
  }
});

it("lets the bot honor a request to keep webhook results out of chat", async () => {
  const { alice, bot } = await setup();
  const create = creationTools(h.ctx, bot, alice).create_webhook!.execute!;
  const options = { toolCallId: "create", messages: [], context: {} };
  const input = { name: "Quiet", prompt: "Summarize {{payload}}", postToChat: false };
  await create(input as never, options);
  const hooks = await h.call("GET", "webhooks", undefined, 200, alice);
  expect(hooks.items).toMatchObject([{ name: "Quiet", postToChat: false }]);
  await expect(create({ ...input, postToChat: true } as never, options)).rejects.toThrow("different settings");
});

it("enforces the cap under concurrent calls, reclaims deleted slots, and validates cadence", async () => {
  const { alice, bot } = await setup();
  const tools = creationTools(h.ctx, bot, alice);
  const call = (name: string, cron: string) => tools.create_routine!.execute!({ name, prompt: "Report status.", cron, timezone: "UTC" } as never, { toolCallId: name, messages: [], context: {} });
  await expect(call("too frequent", "* * * * *")).rejects.toThrow(/at most hourly/);
  const concurrent = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => call("Daily " + i, "0 9 * * *")));
  expect(concurrent.filter(r => r.status === "fulfilled")).toHaveLength(3);
  for (const result of concurrent) if (result.status === "rejected") expect(result.reason.message).toMatch(/already has 3/);
  const { items } = await h.call("GET", "routines", undefined, 200, alice);
  expect(items).toHaveLength(3);
  expect(items[0].nextRunAt).toBeGreaterThan(h.ctx.now());
  await h.call("DELETE", "routines/" + items[0].id, undefined, 200, alice);
  const retries = await Promise.all(Array.from({ length: 5 }, () => call("Replacement", "0 9 * * *"))) as { created: boolean; id: string }[];
  expect(retries.filter(r => r.created)).toHaveLength(1);
  expect(new Set(retries.map(r => r.id)).size).toBe(1);
});

it("withholds creation tools from other users and unattended runs", async () => {
  const { bot, direct } = await setup();
  const bob = await h.addUser("bob");
  const id = await direct(bob);
  const message = 'create a routine "Again": Make another routine.';
  const chunks = await readChunks(await h.send(id, message, {}, bob));
  expect(chunks.some(c => c.toolName === "create_routine")).toBe(false);
  await h.ctx.services.runner!.run({ botId: bot.id, ownerId: "alice", prompt: message, trigger: { type: "routine", ref: "parent" } });
  expect((await h.call("GET", "routines")).items).toHaveLength(0);
});

it.each([false, true])("waits for the decision on scheduled work (approve=%s)", async approved => {
  const input = { name: "Standup", prompt: "Summarize incidents.", cron: "0 9 * * 1-5", timezone: "America/Chicago" };
  const model = scripted([{ tool: "create_routine", input }, { text: "Done." }]);
  const { alice, direct } = await setup({ resolveModel: () => model });
  const id = await direct(alice);
  const chunks = await readChunks(await h.send(id, "Schedule weekday incident reports", {}, alice));
  const request = chunks.find(chunk => chunk.type === "tool-approval-request");
  expect(request?.reason).toContain("America/Chicago");
  expect(request?.reason).toContain("9:00 AM");
  const list = () => h.call("GET", "routines", undefined, 200, alice);
  expect((await list()).items).toHaveLength(0);
  const stored = (await h.messages(id, alice)).flatMap(m => m.parts).find(part => part.state === "approval-requested");
  expect(stored).toMatchObject({ input, approval: { requestReason: request.reason } });
  h.clock.time += 7 * 86_400_000;
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: request.toolCallId, approved }, 200, alice);
  await h.idle();
  const { items } = await list();
  expect(items).toHaveLength(approved ? 1 : 0);
  if (approved) {
    expect(items[0]).toMatchObject({ enabled: true, prompt: input.prompt, trigger: { type: "schedule", cron: input.cron, timezone: input.timezone } });
    expect(items[0].nextRunAt).toBeGreaterThan(h.ctx.now());
  }
});

it.each(["routine", "webhook"] as const)("compares %s retries with the current resource after edits", async kind => {
  const { alice, bot, direct } = await setup();
  const conversation = await direct(alice);
  const send = async (name: string, prompt: string) => readChunks(await h.send(conversation, `create a ${kind} "${name}": ${prompt}`, {}, alice));
  const result = (chunks: Awaited<ReturnType<typeof readChunks>>) => chunks.find(chunk => chunk.type === "tool-output-available")?.output;
  const original = result(await send("Review", "Original prompt."));
  const path = `${kind}s/${original.id}`;
  const newPrompt = "Check production errors.";
  const patch = kind === "routine" ? { prompt: newPrompt } : { target: { type: "bot", botId: bot.id, promptTemplate: newPrompt } };
  await h.call("PATCH", path, patch, 200, alice);
  expect((await send("Review", "Original prompt.")).find(c => c.type === "tool-output-error")?.errorText).toContain("different settings");
  expect(result(await send("Review", newPrompt))).toMatchObject({ id: original.id, created: false });
  await h.call("PATCH", path, { name: "Production review" }, 200, alice);
  expect(result(await send("Production review", newPrompt))).toMatchObject({ id: original.id, name: "Production review", created: false });
  const replacement = result(await send("Review", "Original prompt."));
  expect(replacement.created).toBe(true);
  expect(replacement.id).not.toBe(original.id);
  await h.call("PATCH", path, { enabled: false }, 200, alice);
  expect((await send("Production review", newPrompt)).find(c => c.type === "tool-output-error")?.errorText).toContain("different settings");
  expect((await h.call("GET", path, undefined, 200, alice)).enabled).toBe(false);
});
