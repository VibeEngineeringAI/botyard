/** Checkpoints a member receives carry no model or token counts; an admin who takes part gets the full record. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CompactionSettings, Conversation, Message, ModelPolicy, keys, type TextModel } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import queue from "../queue/index.ts";
import compaction from "./index.ts";

let h: BotyardApp;
const id = "conv_cp";
const root = "/api/conversations/" + id;
const settings = CompactionSettings.parse({ keepRecentMessages: 2, summaryMaxTokens: 200, toolOutputChars: 200 });
const policy = ModelPolicy.parse({ id: "policy", name: "Test", tasks: {}, complexity: {}, compaction: settings, createdAt: 1, updatedAt: 1 });

beforeEach(async () => {
  h = await createTestApp({ modules: [queue, compaction], testViewers: true, testDefaultViewer: null });
  const generate = vi.fn<TextModel["generate"]>(async () => ({ text: "Brief.", choice: { provider: "prv_secret", model: "secret-model-slug" } }));
  h.ctx.services.text = { generate, estimateTokens: (text) => Math.ceil(text.length / 4) };
  h.ctx.services.models = { policyForBot: async () => policy, resolve: async () => ({ candidates: [] }), record: async () => {} };
  await h.ctx.docs.put(keys.workspace, keys.conversation(id), Conversation.parse({
    id, title: "Plan", kind: "group", botIds: ["writer", "reviewer"], ownerId: "lead", memberIds: ["guest"], createdAt: 0, updatedAt: 0,
  }));
  for (let n = 1; n <= 8; n++) {
    const message = Message.parse({ id: "m" + n.toString().padStart(4, "0"), conversationId: id, author: { type: "user" }, userId: "lead", role: "user",
      parts: [{ type: "text", text: "Request " + n }], createdAt: n });
    await h.ctx.docs.put(keys.messages(id), keys.message(message.id), message);
  }
});
afterEach(async () => { await h.close(); });

const as = (userId: string, role: string) => ({ [TEST_VIEWER_HEADER]: JSON.stringify({ userId, role, via: "session", name: userId, email: userId + "@test.local" }) });
async function call(path: string, method: string, userId: string, role: string) {
  const res = await h.app.request(root + path, { method, headers: as(userId, role) });
  return { status: res.status, text: await res.text() };
}

it("members get MemberCheckpoint from the list, compact and rebuild routes", async () => {
  const compacted = await call("/compact", "POST", "guest", "member");
  expect(compacted.status).toBe(200);
  const rebuilt = await call("/checkpoints/rebuild", "POST", "guest", "member");
  expect(rebuilt.status).toBe(200);
  const listed = await call("/checkpoints", "GET", "guest", "member");
  for (const { text } of [compacted, rebuilt, listed]) {
    expect(text).not.toMatch(/secret-model-slug|prv_secret|tokensBefore|tokensAfter|"model"/);
    expect(text).toContain("Brief.");
  }
  const full = await call("/checkpoints", "GET", "lead", "admin");
  expect(full.text).toContain("secret-model-slug");
  expect(full.text).toContain("tokensBefore");
  expect((await call("/checkpoints", "GET", "stranger", "admin")).status).toBe(404);
  expect((await h.app.request(root + "/checkpoints")).status).toBe(401);
});
