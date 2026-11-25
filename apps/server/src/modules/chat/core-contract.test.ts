import { expect, it, vi } from "vitest";
import { keys, Message } from "@botyard/core";

it("preserves incomplete in the stored message schema", () => {
  const message = Message.parse({ id: "m", conversationId: "c", author: { type: "system" }, role: "system", parts: [], createdAt: 0, meta: { incomplete: true } });
  expect(message.meta).toHaveProperty("incomplete", true);
});

it("declares the persisted chat keys centrally", () => {
  expect(keys).toMatchObject({
    directIndex: expect.any(Function), botDmIndex: expect.any(Function),
    spendKey: expect.any(Function), turnLock: "lock#turn", turnHolder: expect.any(Function),
    messagePartsPrefix: expect.any(Function), messageParts: expect.any(Function),
  });
});

it("delivers a committed chat event to a second server sharing the stores", async () => {
  const { startHarness, readChunks } = await import("./test-helpers.ts");
  const { createTestApp } = await import("../../app.ts");
  const one = await startHarness();
  const two = await createTestApp({ modules: [], docs: one.ctx.docs, objects: one.ctx.objects });
  try {
    const events: string[] = [];
    two.ctx.events.subscribe(e => events.push(e.type));
    const bot = await one.addBot("Atlas");
    const id = (await one.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
    await readChunks(await one.send(id, "hi"));
    await one.idle();
    expect((await two.ctx.docs.query(keys.messages(id), { prefix: "msg#" })).items).toHaveLength(2);
    // Another process sees the event once its poller reads the shared partition.
    await vi.waitFor(() => expect(events).toContain("message.created"), { timeout: 2000, interval: 20 });
  } finally {
    await one.close();
    await two.close();
  }
});

it("publishes message.updated for an approval decision on a stored message", async () => {
  const { startHarness, readChunks, fakeCoordinator } = await import("./test-helpers.ts");
  const { ComputerSpec } = await import("@botyard/core");
  const h = await startHarness();
  try {
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }), requireApprovalFor: ["computer_exec"] });
    const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
    const chunks = await readChunks(await h.send(id, "run pwd"));
    await h.idle();
    h.events.length = 0;
    const call = chunks.find(c => c.type === "tool-approval-request");
    await h.call("POST", `conversations/${id}/approvals`, { toolCallId: call.toolCallId, approved: false });
    await h.idle();
    expect(h.events).toContainEqual({ type: "message.updated", conversationId: id, messageId: chunks.find(c => c.type === "start").messageId });
  } finally {
    await h.close();
  }
});
