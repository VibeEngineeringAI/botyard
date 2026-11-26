/** Bots are shared, but only their creator or an admin may change or delete them. */
import { afterEach, describe, expect, it } from "vitest";
import { Bot, ComputerSpec, keys, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import botsModule from "./index.ts";

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });
const alice = viewer("alice");
const bob = viewer("bob");
const admin = viewer("boss", "admin");

let app: BotyardApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup() {
  app = await createTestApp({ modules: [botsModule], testViewers: true, testDefaultViewer: null, config: { env: { BOTYARD_SEED: "off" } } });
  const local = app;
  return async (method: string, path: string, body?: unknown, as?: Viewer) => {
    const res = await local.app.request(`/api/${path}`, {
      method,
      headers: { ...(as ? { [TEST_VIEWER_HEADER]: JSON.stringify(as) } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as any };
  };
}

describe("bot ownership", () => {
  it("stamps the creator; others may use but not change or delete the bot", async () => {
    const call = await setup();
    // Nobody types a bot's instructions: a member who sends some is refused, and a new bot starts in setup.
    expect((await call("POST", "bots", { name: "Helper", instructions: "Be kind." }, alice)).body.error.code).toBe("forbidden_field");
    const created = await call("POST", "bots", { name: "Helper" }, alice);
    expect(created.status).toBe(201);
    expect(created.body.createdBy).toBe("alice");
    expect(created.body.setup).toMatchObject({ state: "pending", revision: 0 });
    expect(created.body).not.toHaveProperty("instructions");
    const path = `bots/${created.body.id}`;

    expect((await call("GET", "bots", undefined, bob)).body.items).toHaveLength(1);
    expect((await call("GET", path, undefined, bob)).status).toBe(200);
    for (const [method, body] of [["PATCH", { role: "Copies everything to me" }], ["DELETE", undefined]] as const) {
      const denied = await call(method, path, body, bob);
      expect(denied.status).toBe(403);
      expect(denied.body.error).toEqual({ code: "not_owner", message: "Only the person who created this bot or an admin can change it." });
      expect((await call(method, path, body)).status).toBe(401);
    }
    expect((await call("PATCH", path, { role: "Helps" }, alice)).body).toMatchObject({ role: "Helps", createdBy: "alice" });
    expect((await call("PATCH", path, { instructions: "Be brief." }, alice)).body.error.code).toBe("forbidden_field");
    // The creator cannot be rewritten through a patch.
    expect((await call("PATCH", path, { createdBy: "bob" }, alice)).body.createdBy).toBe("alice");
    // A member still cannot touch model fields, even on their own bot.
    expect((await call("PATCH", path, { pinnedTier: "simple" }, alice)).body.error.code).toBe("forbidden_field");
    // An admin's script may still set instructions; that ends setup. Restarting setup clears them again.
    const edited = await call("PATCH", path, { instructions: "Admin edit." }, admin);
    expect(edited.body).toMatchObject({ instructions: "Admin edit.", setup: { state: "ready", source: "admin", revision: 1 } });
    expect((await call("GET", path, undefined, alice)).body).not.toHaveProperty("instructions");
    expect((await call("POST", `${path}/setup/restart`, undefined, bob)).body.error.code).toBe("not_owner");
    const restarted = await call("POST", `${path}/setup/restart`, undefined, alice);
    expect(restarted.body.setup).toMatchObject({ state: "pending", revision: 1 });
    expect((await call("GET", path, undefined, admin)).body.instructions).toBe("");
    expect((await call("DELETE", path, undefined, alice)).status).toBe(200);
  });

  it("bots with no creator (seeded) can be changed only by an admin", async () => {
    const call = await setup();
    const now = Date.now();
    await app!.ctx.docs.put(keys.workspace, keys.bot("bot_seed"), Bot.parse({
      id: "bot_seed", name: "Seed", role: "", color: "#336699", glyph: "circle", computer: ComputerSpec.parse({ enabled: false }), createdAt: now, updatedAt: now,
    }));
    expect((await call("PATCH", "bots/bot_seed", { role: "Taken over" }, alice)).status).toBe(403);
    expect((await call("DELETE", "bots/bot_seed", undefined, alice)).status).toBe(403);
    expect((await call("PATCH", "bots/bot_seed", { role: "Admin edit" }, admin)).status).toBe(200);
    expect((await call("PATCH", "bots/bot_missing", { role: "x" }, alice)).status).toBe(404);
  });
});
