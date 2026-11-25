import { afterAll, describe, expect, it } from "vitest";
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
