/** Who may change or remove an install, and who may install items that run on the server host. */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { keys, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { DEFAULT_CATALOG_DIR } from "./catalog.ts";
import { createMarketplaceModule } from "./index.ts";

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });
const alice = viewer("alice");
const bob = viewer("bob");
const admin = viewer("boss", "admin");

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "botyard-fix-privacy-catalog-"));
  for (const id of ["github-mcp", "pr-review", "release-notes", "code-review-kit", "time-mcp"]) cpSync(join(DEFAULT_CATALOG_DIR, id), join(dir, id), { recursive: true });
  mkdirSync(join(dir, "host-tool"));
  writeFileSync(join(dir, "host-tool", "item.json"), JSON.stringify({
    id: "host-tool", type: "mcp", name: "Host tool", publisher: "Test", description: "Runs on the server host.", version: "1.0.0",
    categories: ["utilities"], icon: { glyph: "circle", color: "#112233" }, readme: "Test item.", permissions: ["Runs on the host."], tools: ["x"],
    mcp: { transport: "stdio", command: "true", args: [], runsOn: "host" },
  }));
  mkdirSync(join(dir, "host-bundle"));
  writeFileSync(join(dir, "host-bundle", "item.json"), JSON.stringify({
    id: "host-bundle", type: "bundle", name: "Host bundle", publisher: "Test", description: "Contains a host tool.", version: "1.0.0",
    categories: ["utilities"], icon: { glyph: "circle", color: "#112233" }, readme: "Test bundle.", permissions: ["Runs on the host."],
    bundle: { items: ["time-mcp", "host-tool"] },
  }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let app: BotyardApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup(env: Record<string, string> = {}) {
  app = await createTestApp({
    modules: [createMarketplaceModule({ catalogDir: dir, refreshOnStartup: false })],
    testViewers: true,
    testDefaultViewer: null,
    config: { env: { NODE_ENV: "test", ...env } },
  });
  const local = app;
  await local.ctx.docs.put(keys.workspace, keys.bot("bot_a"), { id: "bot_a", createdBy: "alice" });
  await local.ctx.docs.put(keys.workspace, keys.bot("bot_b"), { id: "bot_b", createdBy: "bob" });
  for (const person of [alice, bob, admin]) await local.ctx.docs.put(keys.workspace, keys.user(person.userId), { id: person.userId, role: person.role });
  return async (method: string, path: string, body?: unknown, as?: Viewer) => {
    const res = await local.app.request(`/api/${path}`, {
      method,
      headers: { ...(as ? { [TEST_VIEWER_HEADER]: JSON.stringify(as) } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as any };
  };
}

describe("installs", () => {
  it("record who installed them; only they or an admin may change secrets or bots, or remove them", async () => {
    const call = await setup();
    const installed = await call("PUT", "installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "alice-token" } }, alice);
    expect(installed.status).toBe(200);
    expect(installed.body.installedBy).toBe("alice");

    for (const body of [{ botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "bob-token" } }, { botIds: "all" }]) {
      const denied = await call("PUT", "installs/github-mcp", body, bob);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("not_owner");
    }
    // Nor may they change its version, even while taking nothing else off it.
    const record = await app!.ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.install("github-mcp"));
    await app!.ctx.docs.put(keys.workspace, keys.install("github-mcp"), { ...record!.data, version: "0.9.0" });
    const moved = await call("PUT", "installs/github-mcp", { botIds: ["bot_a"], version: "1.0.0" }, bob);
    expect(moved.status).toBe(403);
    expect(moved.body.error.code).toBe("not_owner");
    await app!.ctx.docs.put(keys.workspace, keys.install("github-mcp"), record!.data);

    const removal = await call("DELETE", "installs/github-mcp", undefined, bob);
    expect(removal.status).toBe(403);
    expect(removal.body.error.code).toBe("not_owner");
    expect((await call("GET", "installs", undefined)).status).toBe(401);

    // Everyone can still see what is installed.
    expect((await call("GET", "installs", undefined, bob)).body.items.map((i: { itemId: string }) => i.itemId)).toEqual(["github-mcp"]);
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a"] }, alice)).body.installedBy).toBe("alice");
    const byAdmin = await call("PUT", "installs/github-mcp", { botIds: "all" }, admin);
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body.installedBy).toBe("alice");
    expect((await call("DELETE", "installs/github-mcp", undefined, admin)).status).toBe(200);
  });

  it("a bundle cannot overwrite the secrets of a member someone else installed", async () => {
    const call = await setup();
    expect((await call("PUT", "installs/code-review-kit", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "alice-token" } }, alice)).status).toBe(200);
    // Bob installs the same bundle's member directly: that is changing Alice's record.
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_b"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "bob-token" } }, bob)).status).toBe(403);
    expect((await call("DELETE", "installs/code-review-kit", undefined, bob)).status).toBe(403);
  });

  it("with no installer (older data) can be changed only by an admin", async () => {
    const call = await setup();
    expect((await call("PUT", "installs/time-mcp", { botIds: "all" }, admin)).status).toBe(200);
    const doc = await app!.ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.install("time-mcp"));
    const { installedBy: _by, ...older } = doc!.data;
    await app!.ctx.docs.put(keys.workspace, keys.install("time-mcp"), older);
    expect((await call("DELETE", "installs/time-mcp", undefined, alice)).status).toBe(403);
    expect((await call("DELETE", "installs/time-mcp", undefined, admin)).status).toBe(200);
  });

  it.each<Record<string, string>>([{}, { BOTYARD_ALLOW_HOST_MCP: "1" }])("items that run on the host need an admin (env %o)", async (env) => {
    const call = await setup(env);
    for (const id of ["host-tool", "host-bundle"]) {
      const denied = await call("PUT", `installs/${id}`, { botIds: ["bot_a"] }, alice);
      expect(denied.status, id).toBe(403);
      expect(denied.body.error).toEqual({ code: "forbidden", message: "Only an admin can install items that run on the server itself." });
    }
    expect((await call("PUT", "installs/time-mcp", { botIds: ["bot_a"] }, alice)).status).toBe(200);
    expect((await call("PUT", "installs/host-tool", { botIds: "all" }, admin)).status).toBe(200);
  });
  it("a host-run tool server reaches bots only while an admin's install stands behind it", async () => {
    const call = await setup({ BOTYARD_ALLOW_HOST_MCP: "1" });
    const users = app!.ctx.docs;
    await users.put(keys.workspace, keys.user("boss"), { id: "boss", role: "admin" });
    await users.put(keys.workspace, keys.user("alice"), { id: "alice", role: "member" });
    expect((await call("PUT", "installs/host-tool", { botIds: "all" }, admin)).status).toBe(200);
    const names = async () => (await app!.ctx.services.capabilities!.forBot("bot_a")).mcpServers.map((server) => server.itemId);
    expect(await names()).toContain("host-tool");

    // An install made before installs had an owner, or by someone who is not an admin, is not handed to bots.
    for (const installedBy of [undefined, "alice", "nobody"]) {
      const doc = await users.get<Record<string, unknown>>(keys.workspace, keys.install("host-tool"));
      const { installedBy: _old, ...rest } = doc!.data;
      await users.put(keys.workspace, keys.install("host-tool"), installedBy ? { ...rest, installedBy } : rest);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const fresh = await createTestApp({
        modules: [createMarketplaceModule({ catalogDir: dir, refreshOnStartup: false })],
        docs: app!.ctx.docs,
        objects: app!.ctx.objects,
        config: { env: { NODE_ENV: "test", BOTYARD_ALLOW_HOST_MCP: "1" } },
      });
      expect((await fresh.ctx.services.capabilities!.forBot("bot_a")).mcpServers.map((server) => server.itemId), String(installedBy)).not.toContain("host-tool");
    }

    // A demoted admin's install stops being trusted too.
    const doc = await users.get<Record<string, unknown>>(keys.workspace, keys.install("host-tool"));
    await users.put(keys.workspace, keys.install("host-tool"), { ...doc!.data, installedBy: "boss" });
    await users.put(keys.workspace, keys.user("boss"), { id: "boss", role: "member" });
    const fresh = await createTestApp({
      modules: [createMarketplaceModule({ catalogDir: dir, refreshOnStartup: false })],
      docs: app!.ctx.docs,
      objects: app!.ctx.objects,
      config: { env: { NODE_ENV: "test", BOTYARD_ALLOW_HOST_MCP: "1" } },
    });
    expect((await fresh.ctx.services.capabilities!.forBot("bot_a")).mcpServers.map((server) => server.itemId)).not.toContain("host-tool");
  });
  it("a member puts an install only on bots they manage, never on every bot; a bot's creator can take their bot off anyone's install", async () => {
    const call = await setup();
    const docs = app!.ctx.docs;
    await docs.put(keys.workspace, keys.bot("bot_a2"), { id: "bot_a2", createdBy: "alice" });
    const token = { GITHUB_PERSONAL_ACCESS_TOKEN: "alice-token" };
    expect(await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_b"], secrets: token }, alice)).toMatchObject({ status: 403, body: { error: { code: "not_owner" } } });
    expect(await call("PUT", "installs/github-mcp", { botIds: "all", secrets: token }, alice)).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    expect((await call("PUT", "installs/code-review-kit", { botIds: ["bot_b"], secrets: token }, alice)).status).toBe(403);
    expect((await call("GET", "installs", undefined, alice)).body.items).toEqual([]);

    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_a2"], secrets: token }, alice)).status).toBe(200);
    // Alice cannot add Bob's bot later either. An admin can list it, but a member's install still
    // reaches only the bots that member manages.
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_a2", "bot_b"] }, alice)).status).toBe(403);
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_a2", "bot_b"] }, admin)).status).toBe(200);
    const servers = async (botId: string) => (await app!.ctx.services.capabilities!.forBot(botId)).mcpServers.map((server) => server.itemId);
    expect(await servers("bot_b")).toEqual([]);
    expect(await servers("bot_a")).toEqual(["github-mcp"]);

    // Bob takes his bot off; nothing else about Alice's install changes.
    const before = (await docs.get<Record<string, unknown>>(keys.workspace, keys.install("github-mcp")))!.data;
    for (const body of [{ botIds: ["bot_a"] }, { botIds: ["bot_a", "bot_a2", "bot_b", "bot_x"] }, { botIds: ["bot_a", "bot_a2"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "bob-token" } }]) {
      expect(await call("PUT", "installs/github-mcp", body, bob), JSON.stringify(body)).toMatchObject({ status: 403, body: { error: { code: "not_owner" } } });
    }
    const takenOff = await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_a2"] }, bob);
    expect(takenOff.status).toBe(200);
    expect(takenOff.body).toMatchObject({ installedBy: "alice", botIds: ["bot_a", "bot_a2"], secretNames: ["GITHUB_PERSONAL_ACCESS_TOKEN"] });
    const after = (await docs.get<Record<string, unknown>>(keys.workspace, keys.install("github-mcp")))!.data;
    expect({ ...after, botIds: before.botIds, updatedAt: before.updatedAt }).toEqual(before);
    // Saving the same list again changes nothing.
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_a2"] }, bob)).status).toBe(200);

    // Bundles follow the same rule: Bob takes his bot off an admin's bundle, and the bundle's members leave it too.
    expect((await call("PUT", "installs/release-notes", { botIds: ["bot_b"] }, admin)).status).toBe(200);
    expect((await call("PUT", "installs/code-review-kit", { botIds: ["bot_a", "bot_b"] }, admin)).status).toBe(200);
    expect(await servers("bot_b")).toEqual(["github-mcp"]);
    expect((await call("PUT", "installs/code-review-kit", { botIds: ["bot_b"] }, bob)).status).toBe(403);
    expect((await call("PUT", "installs/code-review-kit", { botIds: ["bot_a"] }, bob)).status).toBe(200);
    expect(await servers("bot_b")).toEqual([]);
    expect((await app!.ctx.services.capabilities!.forBot("bot_b")).skills.map((skill) => skill.itemId)).toEqual(["release-notes"]);
  });

  it("an \"all\" install a member made before only admins could choose it reaches only the bots they manage", async () => {
    const call = await setup();
    const docs = app!.ctx.docs;
    expect((await call("PUT", "installs/time-mcp", { botIds: ["bot_a"] }, alice)).status).toBe(200);
    expect((await call("PUT", "installs/release-notes", { botIds: ["bot_a"] }, alice)).status).toBe(200);
    for (const id of ["time-mcp", "release-notes"]) {
      const doc = (await docs.get<Record<string, unknown>>(keys.workspace, keys.install(id)))!;
      await docs.put(keys.workspace, doc.sk, { ...doc.data, botIds: "all" });
    }
    const reach = async (botId: string) => {
      const fresh = await createTestApp({
        modules: [createMarketplaceModule({ catalogDir: dir, refreshOnStartup: false })],
        docs, objects: app!.ctx.objects, config: { env: { NODE_ENV: "test" } },
      });
      try {
        const found = await fresh.ctx.services.capabilities!.forBot(botId);
        return [...found.mcpServers, ...found.skills].map((entry) => entry.itemId).sort();
      } finally { await fresh.close(); }
    };
    expect(await reach("bot_a")).toEqual(["release-notes", "time-mcp"]);
    expect(await reach("bot_b")).toEqual([]);
    // Once its installer is an admin, "all" means every bot.
    await docs.put(keys.workspace, keys.user("alice"), { id: "alice", role: "admin" });
    expect(await reach("bot_b")).toEqual(["release-notes", "time-mcp"]);
    // Disabled, they no longer stand behind it for anyone else's bot.
    await docs.put(keys.workspace, keys.user("alice"), { id: "alice", role: "admin", disabled: true });
    expect(await reach("bot_b")).toEqual([]);
    expect(await reach("bot_a")).toEqual(["release-notes", "time-mcp"]);
  });

  it("a member cannot turn an old \"all\" install into a list of other people's bots, and an old list naming them reaches only the member's bots", async () => {
    const call = await setup();
    const docs = app!.ctx.docs;
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "alice-token" } }, alice)).status).toBe(200);
    const record = (await docs.get<Record<string, unknown>>(keys.workspace, keys.install("github-mcp")))!;
    await docs.put(keys.workspace, record.sk, { ...record.data, botIds: "all" });
    expect(await call("PUT", "installs/github-mcp", { botIds: ["bot_b"] }, alice)).toMatchObject({ status: 403, body: { error: { code: "not_owner" } } });
    expect(await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_b"] }, alice)).toMatchObject({ status: 403 });
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a"] }, alice)).status).toBe(200);

    // A list written before the check, naming Bob's bot: Alice's credentials stay off it.
    const current = (await docs.get<Record<string, unknown>>(keys.workspace, keys.install("github-mcp")))!;
    await docs.put(keys.workspace, current.sk, { ...current.data, botIds: ["bot_a", "bot_b"] });
    const fresh = await createTestApp({
      modules: [createMarketplaceModule({ catalogDir: dir, refreshOnStartup: false })],
      docs, objects: app!.ctx.objects, config: { env: { NODE_ENV: "test" } },
    });
    try {
      const reach = async (botId: string) => (await fresh.ctx.services.capabilities!.forBot(botId)).mcpServers.map((server) => server.itemId);
      expect(await reach("bot_a")).toEqual(["github-mcp"]);
      expect(await reach("bot_b")).toEqual([]);
    } finally { await fresh.close(); }
  });

  it("an install's stored credentials stop reaching bots once its installer is disabled or deleted", async () => {
    const call = await setup();
    const docs = app!.ctx.docs;
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "alice-token" } }, alice)).status).toBe(200);
    expect((await call("PUT", "installs/time-mcp", { botIds: ["bot_a"] }, alice)).status).toBe(200);
    const servers = async () => {
      const fresh = await createTestApp({
        modules: [createMarketplaceModule({ catalogDir: dir, refreshOnStartup: false })],
        docs, objects: app!.ctx.objects, config: { env: { NODE_ENV: "test" } },
      });
      try { return (await fresh.ctx.services.capabilities!.forBot("bot_a")).mcpServers.map((server) => server.itemId); }
      finally { await fresh.close(); }
    };
    expect(await servers()).toEqual(["github-mcp", "time-mcp"]);
    await docs.put(keys.workspace, keys.user("alice"), { id: "alice", role: "member", disabled: true });
    expect(await servers()).toEqual(["time-mcp"]);
    await docs.delete(keys.workspace, keys.user("alice"));
    expect(await servers()).toEqual(["time-mcp"]);
    await docs.put(keys.workspace, keys.user("alice"), { id: "alice", role: "member" });
    expect(await servers()).toEqual(["github-mcp", "time-mcp"]);
  });

  it("a bundle cannot extend another person's install, and its secrets, to more bots", async () => {
    const call = await setup();
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "alice-token" } }, alice)).status).toBe(200);
    const denied = await call("PUT", "installs/code-review-kit", { botIds: ["bot_b"] }, bob);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("not_owner");
    expect((await app!.ctx.services.capabilities!.forBot("bot_b")).mcpServers).toEqual([]);
    expect((await call("GET", "installs", undefined, bob)).body.items.map((install: { itemId: string }) => install.itemId)).toEqual(["github-mcp"]);
    // The owner can still install the bundle on their own bots, and can then remove what is theirs.
    expect((await call("PUT", "installs/code-review-kit", { botIds: ["bot_a"] }, alice)).status).toBe(200);
    expect((await app!.ctx.services.capabilities!.forBot("bot_a")).mcpServers.map((server) => server.itemId)).toContain("github-mcp");
    expect((await call("DELETE", "installs/code-review-kit", undefined, alice)).status).toBe(200);
    expect((await call("DELETE", "installs/github-mcp", undefined, alice)).status).toBe(200);
  });
});
