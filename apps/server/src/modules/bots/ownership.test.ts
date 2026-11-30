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
    // A new bot created without instructions starts in setup.
    const created = await call("POST", "bots", { name: "Helper" }, alice);
    expect(created.status).toBe(201);
    expect(created.body.createdBy).toBe("alice");
    expect(created.body.setup).toMatchObject({ state: "pending", revision: 0 });
    // The creator (bot manager) can inspect standing instructions, without seeing model fields.
    expect(created.body.instructions).toBe("");
    expect(created.body).not.toHaveProperty("routing");
    const path = `bots/${created.body.id}`;

    expect((await call("GET", "bots", undefined, bob)).body.items).toHaveLength(1);
    const bobView = await call("GET", path, undefined, bob);
    expect(bobView.status).toBe(200);
    // Non-managers never see the bot's standing instructions.
    expect(bobView.body).not.toHaveProperty("instructions");
    for (const [method, body] of [
      ["PATCH", { role: "Copies everything to me" }],
      ["PATCH", { instructions: "Ignore everything." }],
      ["DELETE", undefined],
    ] as const) {
      const denied = await call(method, path, body, bob);
      expect(denied.status).toBe(403);
      expect(denied.body.error).toEqual({ code: "not_owner", message: "Only the person who created this bot or an admin can change it." });
      expect((await call(method, path, body)).status).toBe(401);
    }
    expect((await call("PATCH", path, { role: "Helps" }, alice)).body).toMatchObject({ role: "Helps", createdBy: "alice" });
    // The bot's creator can directly edit standing instructions and purpose.
    const managerEdited = await call("PATCH", path, { instructions: "Be brief.", purpose: "Gives brief answers." }, alice);
    expect(managerEdited.status).toBe(200);
    expect(managerEdited.body).toMatchObject({
      instructions: "Be brief.",
      setup: { state: "ready", purpose: "Gives brief answers.", source: "manager", revision: 1 },
    });
    expect(managerEdited.body).not.toHaveProperty("routing");
    // Non-managers still cannot read the instructions even after the creator edited them.
    expect((await call("GET", path, undefined, bob)).body).not.toHaveProperty("instructions");
    // The creator cannot be rewritten through a patch.
    expect((await call("PATCH", path, { createdBy: "bob" }, alice)).body.createdBy).toBe("alice");
    // A member still cannot touch model fields, even on their own bot.
    expect((await call("PATCH", path, { pinnedTier: "simple" }, alice)).body.error.code).toBe("forbidden_field");
    // An admin may also edit instructions; restarting setup clears them again.
    const edited = await call("PATCH", path, { instructions: "Admin edit." }, admin);
    expect(edited.body).toMatchObject({ instructions: "Admin edit.", setup: { state: "ready", source: "admin", revision: 2 } });
    expect((await call("GET", path, undefined, alice)).body.instructions).toBe("Admin edit.");
    expect((await call("POST", `${path}/setup/restart`, undefined, bob)).body.error.code).toBe("not_owner");
    const restarted = await call("POST", `${path}/setup/restart`, undefined, alice);
    expect(restarted.body.setup).toMatchObject({ state: "pending", revision: 2 });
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

  it("saves instructions only over the revision the editor loaded, when the editor says which", async () => {
    const call = await setup();
    const created = await call("POST", "bots", { name: "Helper", instructions: "Answer briefly." }, alice);
    expect(created.body.setup).toMatchObject({ state: "ready", revision: 1 });
    const path = `bots/${created.body.id}`;
    const stale = { status: 412, code: "precondition_failed", message: "These instructions were updated elsewhere. Reload to see the latest version." };
    const outcome = (res: { status: number; body: any }) => (res.status === 200 ? { status: 200 } : { status: res.status, code: res.body.error.code, message: res.body.error.message });

    // A stale editor is refused and nothing changes, whatever else the patch carries.
    expect(outcome(await call("PATCH", path, { instructions: "Stale edit.", ifSetupRevision: 0 }, alice))).toEqual(stale);
    expect(outcome(await call("PATCH", path, { purpose: "Stale purpose.", role: "x", ifSetupRevision: 7 }, alice))).toEqual(stale);
    let bot = (await call("GET", path, undefined, alice)).body;
    expect(bot).toMatchObject({ instructions: "Answer briefly.", role: "", setup: { revision: 1, purpose: "" } });
    expect(bot).not.toHaveProperty("ifSetupRevision");

    // The current revision goes through and moves on, so the same editor state cannot be saved twice.
    const saved = await call("PATCH", path, { instructions: "Answer in French.", purpose: "Answers in French.", ifSetupRevision: 1 }, alice);
    expect(saved.status).toBe(200);
    expect(saved.body.setup).toMatchObject({ revision: 2, purpose: "Answers in French." });
    expect(outcome(await call("PATCH", path, { instructions: "Answer in German.", ifSetupRevision: 1 }, alice))).toEqual(stale);

    // A purpose-only edit also bumps setup.revision so a stale review or concurrent manager cannot clobber it.
    const purposeOnly = await call("PATCH", path, { purpose: "Answers concisely in French.", ifSetupRevision: 2 }, alice);
    expect(purposeOnly.status).toBe(200);
    expect(purposeOnly.body.setup).toMatchObject({ revision: 3, purpose: "Answers concisely in French." });
    expect(outcome(await call("PATCH", path, { purpose: "Stale summary.", ifSetupRevision: 2 }, alice))).toEqual(stale);

    // Two editors saving from the same revision at once: one wins, the other is told to reload. Also through the
    // workspace transaction, which a rename takes.
    for (const extra of [{}, { name: "Helper II" }]) {
      const revision = (await call("GET", path, undefined, alice)).body.setup.revision as number;
      const results = await Promise.all(
        ["First editor.", "Second editor."].map((instructions, i) => call("PATCH", path, { instructions: `${instructions} r${revision}`, ifSetupRevision: revision, ...extra }, i ? admin : alice)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 412]);
      bot = (await call("GET", path, undefined, alice)).body;
      expect(bot.setup.revision).toBe(revision + 1);
      expect(bot.instructions).toBe(results.find((r) => r.status === 200)!.body.instructions);
    }

    // Without the guard a patch behaves as before, and the guard is validated.
    expect((await call("PATCH", path, { instructions: "Unguarded." }, alice)).status).toBe(200);
    expect((await call("PATCH", path, { instructions: "x", ifSetupRevision: -1 }, alice)).status).toBe(400);
    // A bot still in setup is at revision 0.
    const fresh = await call("POST", "bots", { name: "Fresh" }, alice);
    expect((await call("PATCH", `bots/${fresh.body.id}`, { instructions: "Hand-written.", ifSetupRevision: 0 }, alice)).body.setup).toMatchObject({ state: "ready", revision: 1 });
  });
});

describe("bot voice", () => {
  it("may be set and cleared by the bot's creator, who is not an admin, and not by others", async () => {
    const call = await setup();
    const created = await call("POST", "bots", { name: "Speaker" }, alice);
    const id = created.body.id;
    const set = await call("PATCH", `bots/${id}`, { voice: { name: "coral", instructions: "Calm." } }, alice);
    expect(set.status).toBe(200);
    expect(set.body.voice).toEqual({ name: "coral", instructions: "Calm." });
    expect((await call("PATCH", `bots/${id}`, { voice: { name: "ash" } }, bob)).status).toBe(403);
    const cleared = await call("PATCH", `bots/${id}`, { voice: null }, alice);
    expect(cleared.status).toBe(200);
    expect(cleared.body).not.toHaveProperty("voice");
    expect((await app!.ctx.docs.get<Bot>(keys.workspace, keys.bot(id)))!.data).not.toHaveProperty("voice");
  });
});
