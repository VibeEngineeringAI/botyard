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
  await local.ctx.docs.put(keys.workspace, keys.bot("bot_a"), { id: "bot_a" });
  await local.ctx.docs.put(keys.workspace, keys.bot("bot_b"), { id: "bot_b" });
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
    const removal = await call("DELETE", "installs/github-mcp", undefined, bob);
    expect(removal.status).toBe(403);
    expect(removal.body.error.code).toBe("not_owner");
    expect((await call("GET", "installs", undefined)).status).toBe(401);

    // Everyone can still see what is installed.
    expect((await call("GET", "installs", undefined, bob)).body.items.map((i: { itemId: string }) => i.itemId)).toEqual(["github-mcp"]);
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a", "bot_b"] }, alice)).body.installedBy).toBe("alice");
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
      const denied = await call("PUT", `installs/${id}`, { botIds: "all" }, alice);
      expect(denied.status, id).toBe(403);
      expect(denied.body.error).toEqual({ code: "forbidden", message: "Only an admin can install items that run on the server itself." });
    }
    expect((await call("PUT", "installs/time-mcp", { botIds: "all" }, alice)).status).toBe(200);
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
  it("a bundle cannot extend another person's install, and its secrets, to more bots", async () => {
    const call = await setup();
    expect((await call("PUT", "installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "alice-token" } }, alice)).status).toBe(200);
    const denied = await call("PUT", "installs/code-review-kit", { botIds: ["bot_b"] }, bob);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("not_owner");
    expect((await app!.ctx.services.capabilities!.forBot("bot_b")).mcpServers).toEqual([]);
    expect((await call("GET", "installs", undefined, bob)).body.items.map((install: { itemId: string }) => install.itemId)).toEqual(["github-mcp"]);
    // The owner, or an admin, can still install the bundle; and the owner can then remove what is theirs.
    expect((await call("PUT", "installs/code-review-kit", { botIds: ["bot_b"] }, alice)).status).toBe(200);
    expect((await app!.ctx.services.capabilities!.forBot("bot_b")).mcpServers.map((server) => server.itemId)).toContain("github-mcp");
    expect((await call("DELETE", "installs/code-review-kit", undefined, alice)).status).toBe(200);
    expect((await call("DELETE", "installs/github-mcp", undefined, alice)).status).toBe(200);
  });
});
