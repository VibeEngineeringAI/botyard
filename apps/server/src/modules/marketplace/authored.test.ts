/** Who may put a bot-created skill on which bots, and what reaches a bot at run time. */
import { afterEach, describe, expect, it } from "vitest";
import { keys, type Bot, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { authoredInstall, authoredPublishOps, REVISION_KEY, type AuthoredInstall } from "./authored.ts";
import { createMarketplaceModule } from "./index.ts";
import { effectiveBots, type Installs } from "./installs.ts";
import { parseItem } from "./validate.ts";

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });
const alice = viewer("alice");
const bob = viewer("bob");
const admin = viewer("boss", "admin");
const bot = (id: string, createdBy: string) => ({ id, name: id, glyph: "circle", color: "#112233", createdBy }) as unknown as Bot;
const SKILL = "bot-skill-00000000000000000000000001";

let app: BotyardApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup() {
  app = await createTestApp({
    modules: [createMarketplaceModule({ refreshOnStartup: false, revalidateMs: 0 })],
    testViewers: true,
    testDefaultViewer: null,
    config: { env: { NODE_ENV: "test" } },
  });
  const local = app;
  const docs = local.ctx.docs;
  for (const b of [bot("bot_a", "alice"), bot("bot_a2", "alice"), bot("bot_b", "bob")]) await docs.put(keys.workspace, keys.bot(b.id), b);
  await docs.put(keys.workspace, keys.user("boss"), { id: "boss", role: "admin" });
  await docs.put(keys.workspace, keys.user("alice"), { id: "alice", role: "member" });
  await docs.put(keys.workspace, keys.user("bob"), { id: "bob", role: "member" });
  // Alice's bot published a skill, as the chat module's create_skill tool does.
  const record = authoredInstall(bot("bot_a", "alice"), "alice", 1, SKILL, "Weekly report", "How we write the weekly report.", "Use three bullet points.");
  await docs.transact(keys.workspace, await authoredPublishOps(docs, record));
  const call = async (method: string, path: string, body: unknown, as: Viewer) => {
    const res = await local.app.request(`/api/${path}`, {
      method,
      headers: { [TEST_VIEWER_HEADER]: JSON.stringify(as), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const skillsOf = async (botId: string) => (await local.ctx.services.capabilities!.forBot(botId)).skills.map((skill) => skill.itemId);
  const stored = async () => (await docs.get<AuthoredInstall>(keys.workspace, keys.install(SKILL)))!.data;
  // Writes an install record as another process would, bumping the marketplace revision with it as every writer does.
  const putInstall = async (itemId: string, record: unknown) => {
    const revision = await docs.get(keys.workspace, REVISION_KEY);
    await docs.transact(keys.workspace, [
      { type: "put", sk: REVISION_KEY, data: {}, condition: revision ? { version: revision.version } : "absent" },
      { type: "put", sk: keys.install(itemId), data: record },
    ]);
  };
  return { call, skillsOf, stored, docs, putInstall };
}

describe("bot-created skills", () => {
  it("let a member opt their own bots in and out of someone else's skill, and nothing more", async () => {
    const { call, skillsOf, stored } = await setup();
    expect((await call("GET", `marketplace/items/${SKILL}`, undefined, bob)).body.source).toBe("workspace:bots");

    const optIn = await call("PUT", `installs/${SKILL}`, { botIds: ["bot_a", "bot_b"] }, bob);
    expect(optIn.status).toBe(200);
    expect(optIn.body.botIds).toEqual(["bot_a", "bot_b"]);
    expect(optIn.body.installedBy).toBe("alice");
    expect(optIn.body).not.toHaveProperty("assignedBy");
    expect((await stored()).assignedBy).toEqual({ bot_a: "alice", bot_b: "bob" });
    expect(await skillsOf("bot_b")).toEqual([SKILL]);

    for (const [botIds, code] of [
      [["bot_b"], "not_owner"], // removes Alice's bot
      [["bot_a", "bot_a2", "bot_b"], "not_owner"], // adds Alice's other bot
      ["all", "forbidden"],
    ] as const) {
      const denied = await call("PUT", `installs/${SKILL}`, { botIds }, bob);
      expect(denied.status, JSON.stringify(botIds)).toBe(403);
      expect(denied.body.error.code).toBe(code);
    }
    // The publisher is held to the same rule for Bob's bot.
    expect((await call("PUT", `installs/${SKILL}`, { botIds: ["bot_a"] }, alice)).status).toBe(403);
    expect((await call("PUT", `installs/${SKILL}`, { botIds: ["bot_a", "bot_b"], secrets: { X: "y" } }, bob)).status).toBe(400);
    // Only the publisher or an admin can withdraw the publication.
    expect((await call("DELETE", `installs/${SKILL}`, undefined, bob)).status).toBe(403);
    expect((await stored()).botIds).toEqual(["bot_a", "bot_b"]);

    const optOut = await call("PUT", `installs/${SKILL}`, { botIds: ["bot_a"] }, bob);
    expect(optOut.status).toBe(200);
    expect(await skillsOf("bot_b")).toEqual([]);
    // Alice can take it off every bot she manages and keep it published.
    expect((await call("PUT", `installs/${SKILL}`, { botIds: [] }, alice)).body.botIds).toEqual([]);
    expect((await call("GET", "marketplace/items?type=skill", undefined, bob)).body.items.map((item: { id: string }) => item.id)).toContain(SKILL);
    expect((await call("DELETE", `installs/${SKILL}`, undefined, alice)).status).toBe(200);
    expect((await call("GET", `marketplace/items/${SKILL}`, undefined, bob)).status).toBe(404);
  });

  it("keep admins' full control", async () => {
    const { call, skillsOf, stored } = await setup();
    expect((await call("PUT", `installs/${SKILL}`, { botIds: "all" }, admin)).status).toBe(200);
    expect((await stored()).allAssignedBy).toBe("boss");
    expect(await skillsOf("bot_b")).toEqual([SKILL]);
    // A member cannot narrow an admin's "all", because that would decide for other people's bots.
    expect((await call("PUT", `installs/${SKILL}`, { botIds: ["bot_b"] }, bob)).status).toBe(403);
    expect((await call("PUT", `installs/${SKILL}`, { botIds: ["bot_b"] }, admin)).body.botIds).toEqual(["bot_b"]);
    expect((await stored()).assignedBy).toEqual({ bot_b: "boss" });
    expect((await call("PUT", `installs/${SKILL}`, { botIds: ["bot_nope"] }, admin)).status).toBe(400);
    expect((await call("DELETE", `installs/${SKILL}`, undefined, admin)).status).toBe(200);
  });

  it("reach a bot only while the person who put them there manages it or is an admin", async () => {
    const { call, skillsOf, stored, docs, putInstall } = await setup();
    // A record saved before these rules: Alice's assignment of Bob's bot, and no per-bot record.
    const { assignedBy: _assigned, ...older } = await stored();
    await putInstall(SKILL, { ...older, botIds: ["bot_a", "bot_b"] });
    expect(await skillsOf("bot_a")).toEqual([SKILL]);
    expect(await skillsOf("bot_b")).toEqual([]);

    // A member's "all" reaches only their own bots.
    await putInstall(SKILL, { ...older, botIds: "all" });
    expect(await skillsOf("bot_a2")).toEqual([SKILL]);
    expect(await skillsOf("bot_b")).toEqual([]);

    expect((await call("GET", `marketplace/items/${SKILL}`, undefined, bob)).body.install.botIds).toEqual(["bot_a", "bot_a2"]);
    expect((await call("PUT", `installs/${SKILL}`, { botIds: ["bot_a", "bot_a2", "bot_b"] }, bob)).status).toBe(200);
    expect(await skillsOf("bot_b")).toEqual([SKILL]);
    await docs.put(keys.workspace, keys.bot("bot_b"), bot("bot_b", "carol"));
    expect(await skillsOf("bot_b")).toEqual([]);
    // What the item page shows as its reach follows the same rule, not the stored list.
    const report = (await call("GET", `installs/${SKILL}/grants`, undefined, bob)).body;
    expect(report.install.botIds).toEqual(["bot_a", "bot_a2"]);
    expect(report.reach).toEqual(["bot_a", "bot_a2"]);

    // An admin's assignment stops counting once they are no longer an admin.
    await putInstall(SKILL, { ...older, botIds: "all", allAssignedBy: "boss" });
    expect(await skillsOf("bot_b")).toEqual([SKILL]);
    await docs.put(keys.workspace, keys.user("boss"), { id: "boss", role: "member" });
    expect(await skillsOf("bot_b")).toEqual([]);
  });

  it("isolate a malformed record from the catalog and from other skills", async () => {
    const { call, skillsOf, stored, putInstall } = await setup();
    const good = await stored();
    const bad = "bot-skill-00000000000000000000000002";
    await putInstall(bad, { ...good, id: bad, itemId: bad, authoredItem: { ...good.authoredItem!, id: bad, skill: { files: [{ path: "SKILL.md", content: "no front matter" }] } } });
    const wrong = "bot-skill-00000000000000000000000003";
    await putInstall(wrong, { ...good, id: wrong, itemId: wrong, authoredItem: { name: 5 } });
    expect(await skillsOf("bot_a")).toEqual([SKILL]);
    const listed = await call("GET", "marketplace/items", undefined, bob);
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((item: { id: string }) => item.id)).toContain(SKILL);
    expect(listed.body.items.map((item: { id: string }) => item.id)).not.toContain(bad);
    expect((await call("GET", `marketplace/items/${wrong}`, undefined, bob)).status).toBe(404);
    expect((await call("PUT", `installs/${wrong}`, { botIds: ["bot_b"] }, bob)).status).toBe(404);
  });

  it("are never installed or extended through a bundle", async () => {
    const skill = { id: SKILL, type: "skill", name: "x", publisher: "x", description: "x", version: "1.0.0", icon: { glyph: "circle", color: "#112233" },
      skill: { files: [{ path: "SKILL.md", content: "---\nname: x\ndescription: x\n---\nx" }] } };
    expect(parseItem(skill)).toMatchObject({ ok: false });
    const bundle = parseItem({ ...skill, id: "kit", type: "bundle", skill: undefined, bundle: { items: ["pr-review", SKILL] } });
    expect(bundle.ok).toBe(false);

    // Even a bundle record that lists one (written by other code) does not widen its bots.
    const installs: Installs = new Map([
      ["kit", { pk: "", sk: "", version: 1, updatedAt: 1, data: { id: "kit", itemId: "kit", type: "bundle", version: "1", botIds: "all", secretsEnc: {}, installedAt: 1, updatedAt: 1 } }],
      [SKILL, { pk: "", sk: "", version: 1, updatedAt: 1, data: authoredInstall(bot("bot_a", "alice"), "alice", 1, SKILL, "x", "x", "x") }],
    ]);
    expect(effectiveBots(installs, new Map([["kit", [SKILL]]])).get(SKILL)).toEqual(["bot_a"]);
    expect(parseItem({ ...skill, id: "bot-skill-writer" })).toMatchObject({ ok: true });
  });

  it("publishing bumps the marketplace revision so concurrent install changes retry", async () => {
    const { docs } = await setup();
    const before = (await docs.get(keys.workspace, REVISION_KEY))!.version;
    const record = authoredInstall(bot("bot_b", "bob"), "bob", 2, "bot-skill-00000000000000000000000004", "Two", "Second.", "Text.");
    await docs.transact(keys.workspace, await authoredPublishOps(docs, record));
    expect((await docs.get(keys.workspace, REVISION_KEY))!.version).toBe(before + 1);
  });
});
