import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation, keys, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { conversationReader } from "./access.ts";
import { GONE_SK, conversationVisibleTo } from "./store.ts";

const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

const viewer = (userId: string, role: Viewer["role"] = "member", via: Viewer["via"] = "session"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via });
const people = [viewer("alice"), viewer("bob"), viewer("carol"), viewer("root", "admin"), viewer("svc", "admin", "service")];

async function fixture() {
  const app = await createTestApp({ modules: [] });
  apps.push(app);
  const put = (id: string, extra: Partial<Conversation>) =>
    app.ctx.docs.put(keys.workspace, keys.conversation(id), Conversation.parse({ id, kind: "direct", title: id, botIds: ["bot_x"], createdAt: 1, updatedAt: 1, ...extra }));
  return { ctx: app.ctx, put };
}

describe("conversationReader", () => {
  it("reads a conversation once for any number of viewers", async () => {
    const { ctx, put } = await fixture();
    await put("conv_g", { kind: "group", ownerId: "alice", memberIds: ["bob"] });
    const get = vi.spyOn(ctx.docs, "get");
    const reader = await conversationReader(ctx, "conv_g");
    const answers = await Promise.all(Array.from({ length: 50 }, (_, i) => reader(viewer(i % 3 === 0 ? "alice" : i % 3 === 1 ? "bob" : "carol"))));
    expect(answers.filter(Boolean)).toHaveLength(34);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("reads each source of a bot-to-bot chat once, the first time a viewer needs it", async () => {
    const { ctx, put } = await fixture();
    await put("conv_src", { kind: "group", ownerId: "alice", memberIds: ["bob"] });
    await put("conv_mid", { kind: "bot-dm", sourceConversationId: "conv_src", ownerId: "alice" });
    await put("conv_dm", { kind: "bot-dm", sourceConversationId: "conv_mid", ownerId: "alice" });
    const get = vi.spyOn(ctx.docs, "get");
    const reader = await conversationReader(ctx, "conv_dm");
    expect(get).toHaveBeenCalledTimes(1);
    expect(await Promise.all(people.map((who) => reader(who)))).toEqual([true, true, false, false, false]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("answers as conversationVisibleTo does for every kind, a deleted conversation and a missing one", async () => {
    const { ctx, put } = await fixture();
    await put("conv_direct", { ownerId: "alice" });
    await put("conv_open", {});
    await put("conv_group", { kind: "group", ownerId: "alice", memberIds: ["bob"] });
    await put("conv_run", { kind: "run", ownerId: "carol" });
    await put("conv_run_ownerless", { kind: "run" });
    await put("conv_dm", { kind: "bot-dm", sourceConversationId: "conv_group" });
    await put("conv_dm_lost", { kind: "bot-dm", sourceConversationId: "conv_missing" });
    await put("conv_dm_legacy", { kind: "bot-dm", ownerId: "bob" });
    await put("conv_dm_ownerless", { kind: "bot-dm" });
    await ctx.docs.put(keys.messages("conv_deleted"), GONE_SK, { kind: "group", ownerId: "bob", memberIds: ["carol"] });
    const ids = ["conv_direct", "conv_open", "conv_group", "conv_run", "conv_run_ownerless", "conv_dm", "conv_dm_lost", "conv_dm_legacy", "conv_dm_ownerless", "conv_deleted", "conv_missing"];
    for (const id of ids) {
      const reader = await conversationReader(ctx, id);
      for (const who of people) expect(await reader(who), `${id} for ${who.userId}`).toBe(await conversationVisibleTo(ctx, who, id));
    }
  });

  it("does not keep a read that failed", async () => {
    const { ctx, put } = await fixture();
    await put("conv_src", { ownerId: "alice" });
    await put("conv_dm", { kind: "bot-dm", sourceConversationId: "conv_src" });
    const get = ctx.docs.get.bind(ctx.docs);
    vi.spyOn(ctx.docs, "get").mockImplementationOnce(get).mockRejectedValueOnce(new Error("throttled"));
    const reader = await conversationReader(ctx, "conv_dm");
    await expect(reader(viewer("alice"))).rejects.toThrow("throttled");
    expect(await reader(viewer("alice"))).toBe(true);

    vi.spyOn(ctx.docs, "get").mockRejectedValueOnce(new Error("throttled"));
    await expect(conversationReader(ctx, "conv_src")).rejects.toThrow("throttled");
  });
});
