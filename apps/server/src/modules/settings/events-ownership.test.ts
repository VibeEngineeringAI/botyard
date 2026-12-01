import { afterAll, describe, expect, it, vi } from "vitest";
import { keys, type Viewer } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import settings, { eventFilter } from "./index.ts";

const viewer = (userId: string, role: Viewer["role"]): Viewer => ({ userId, role, name: userId, email: `${userId}@example.com`, via: "session" });

describe("live events about owned things", async () => {
  const { ctx, close } = await createTestApp({ modules: [settings] });
  afterAll(close);
  await ctx.docs.put(keys.workspace, keys.routine("rtn_a"), { id: "rtn_a", createdBy: "alice" });
  await ctx.docs.put(keys.workspace, keys.routine("rtn_old"), { id: "rtn_old" });
  await ctx.docs.put(keys.workspace, keys.hook("hook_a"), { id: "hook_a", createdBy: "alice" });

  it("reach the creator and admins, not other people", async () => {
    const events = [
      { type: "routine.changed" as const, routineId: "rtn_a" },
      { type: "routine.run" as const, routineId: "rtn_a", runId: "run_1", status: "succeeded" as const },
      { type: "webhook.changed" as const, endpointId: "hook_a" },
      { type: "webhook.delivery" as const, endpointId: "hook_a", deliveryId: "dlv_1", status: "processed" as const },
    ];
    for (const event of events) {
      expect(await eventFilter(ctx, viewer("alice", "member"))(event)).toBe(true);
      expect(await eventFilter(ctx, viewer("bob", "member"))(event)).toBe(false);
      expect(await eventFilter(ctx, viewer("root", "admin"))(event)).toBe(true);
    }
  });

  it("go to admins only when the thing has no creator or no longer exists", async () => {
    for (const routineId of ["rtn_old", "rtn_gone"]) {
      const event = { type: "routine.changed" as const, routineId };
      expect(await eventFilter(ctx, viewer("alice", "member"))(event)).toBe(false);
      expect(await eventFilter(ctx, viewer("root", "admin"))(event)).toBe(true);
    }
  });
});

describe("deleting a user", async () => {
  it("runs the cleanup other modules registered and survives one that throws", async () => {
    const { ctx, close } = await createTestApp({ modules: [settings] });
    const seen: string[] = [];
    ctx.userDeletedHooks.push(async () => {
      throw new Error("boom");
    });
    ctx.userDeletedHooks.push(async (userId) => void seen.push(userId));
    for (const hook of ctx.userDeletedHooks) await hook("usr_1").catch(() => undefined);
    expect(seen).toEqual(["usr_1"]);
    await close();
  });
});

describe("the process-wide access cache", () => {
  it("reads an owned record once for every viewer and stream, and again after it changes", async () => {
    const { ctx, close } = await createTestApp({ modules: [settings] });
    try {
      await ctx.docs.put(keys.workspace, keys.routine("rtn_a"), { id: "rtn_a", createdBy: "alice" });
      const get = vi.spyOn(ctx.docs, "get");
      const run = { type: "routine.run" as const, routineId: "rtn_a", runId: "run_1", status: "succeeded" as const };
      // Ten streams for two people check one event at the same moment.
      const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => eventFilter(ctx, viewer(i % 2 ? "bob" : "alice", "member"))(run)));
      expect(answers).toEqual(Array.from({ length: 10 }, (_, i) => i % 2 === 0));
      expect(get).toHaveBeenCalledTimes(1);

      // Handing the routine to bob is announced; the next check reads it afresh.
      await ctx.docs.put(keys.workspace, keys.routine("rtn_a"), { id: "rtn_a", createdBy: "bob" });
      ctx.events.publish({ type: "routine.changed", routineId: "rtn_a" });
      expect(await eventFilter(ctx, viewer("bob", "member"))(run)).toBe(true);
      expect(await eventFilter(ctx, viewer("alice", "member"))(run)).toBe(false);
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      await close();
    }
  });

  it("checks a conversation once per person, forgets it on a change of members, and keeps it for a stored message", async () => {
    let now = 1_000_000;
    const { ctx, close } = await createTestApp({ modules: [settings], now: () => now });
    try {
      const members = new Set(["alice"]);
      const visibleTo = vi.fn(async (who: Viewer) => members.has(who.userId));
      ctx.services.conversationAccess = { visibleTo };
      const message = { type: "message.created" as const, conversationId: "conv_1", messageId: "m1" };
      const check = (userId: string) => eventFilter(ctx, viewer(userId, "member"))(message);

      expect(await Promise.all([check("alice"), check("alice"), check("alice"), check("bob"), check("bob")])).toEqual([true, true, true, false, false]);
      expect(visibleTo).toHaveBeenCalledTimes(2);

      ctx.events.publish({ type: "conversation.changed", conversationId: "conv_1", messageOnly: true });
      members.add("bob");
      expect(await check("bob")).toBe(false);
      expect(visibleTo).toHaveBeenCalledTimes(2);

      ctx.events.publish({ type: "conversation.changed", conversationId: "conv_1" });
      expect(await Promise.all([check("bob"), check("bob")])).toEqual([true, true]);
      expect(visibleTo).toHaveBeenCalledTimes(3);

      // Without an announcement, an answer lasts five seconds.
      expect(await check("alice")).toBe(true);
      members.delete("alice");
      expect(await check("alice")).toBe(true);
      now += 5_000;
      expect(await check("alice")).toBe(false);
    } finally {
      await close();
    }
  });

  it("does not remember a check that failed", async () => {
    const { ctx, close } = await createTestApp({ modules: [settings] });
    try {
      const visibleTo = vi.fn<(who: Viewer, id: string) => Promise<boolean>>()
        .mockRejectedValueOnce(new Error("store unavailable"))
        .mockResolvedValue(true);
      ctx.services.conversationAccess = { visibleTo };
      const event = { type: "bot.working" as const, conversationId: "conv_1", botId: "bot_x", active: true };
      expect(await eventFilter(ctx, viewer("alice", "member"))(event)).toBe(false);
      expect(await eventFilter(ctx, viewer("alice", "member"))(event)).toBe(true);
    } finally {
      await close();
    }
  });
});
