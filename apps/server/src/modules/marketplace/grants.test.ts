/**
 * Uninstalling an item that more than one install record grants: the item's own
 * install and a bundle containing it. The backend effects the web client
 * describes: removing the direct install hands the item to the bundle (it stays
 * on the bundle's bots with its saved secret); the secret goes only when nothing
 * installs the item any more. Also: items that left the catalog stay removable.
 * Secret names and values are synthetic.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MemoryDocumentStore, MemoryObjectStore, keys, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { createMarketplaceModule } from "./index.ts";

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });
const alice = viewer("alice");
const bob = viewer("bob");
const admin = viewer("boss", "admin");
const SECRET = "synthetic-value-not-a-real-key";

const base = { publisher: "Test", version: "1.0.0", categories: ["utilities"], icon: { glyph: "circle", color: "#112233" }, readme: "Test item.", permissions: ["Test."] };
const items = {
  "example-mcp": {
    ...base, id: "example-mcp", type: "mcp", name: "Example MCP", description: "A synthetic tool server.", tools: ["x"],
    secrets: [{ name: "EXAMPLE_API_KEY", label: "Example key", required: true }],
    mcp: { transport: "stdio", command: "example-mcp", args: [], env: { API_KEY: "${EXAMPLE_API_KEY}" } },
  },
  "example-kit": { ...base, id: "example-kit", type: "bundle", name: "Example kit", description: "A synthetic bundle.", bundle: { items: ["example-mcp"] } },
};

let full: string;
let withoutMcp: string;
let kitV2: string;
let mcpOnly: string;
function writeSkill(dir: string, id: string) {
  mkdirSync(join(dir, id, "skill"), { recursive: true });
  writeFileSync(join(dir, id, "item.json"), JSON.stringify({ ...base, id, type: "skill", name: `Skill ${id}`, description: "A synthetic skill.", tools: [] }));
  writeFileSync(join(dir, id, "skill", "SKILL.md"), `---\nname: ${id}\ndescription: Synthetic.\n---\nNothing.\n`);
}
beforeAll(() => {
  full = mkdtempSync(join(tmpdir(), "botyard-grants-catalog-"));
  for (const [id, item] of Object.entries(items)) {
    mkdirSync(join(full, id));
    writeFileSync(join(full, id, "item.json"), JSON.stringify(item));
  }
  // The same catalog after example-mcp was delisted (and so its bundle too, which would no longer be valid).
  withoutMcp = mkdtempSync(join(tmpdir(), "botyard-grants-catalog-"));
  mkdirSync(join(withoutMcp, "placeholder-skill"));
  writeFileSync(join(withoutMcp, "placeholder-skill", "item.json"), JSON.stringify({ ...base, id: "placeholder-skill", type: "skill", name: "Placeholder", description: "Keeps the catalog non-empty.", tools: [] }));
  mkdirSync(join(withoutMcp, "placeholder-skill", "skill"));
  writeFileSync(join(withoutMcp, "placeholder-skill", "skill", "SKILL.md"), "---\nname: placeholder\ndescription: Placeholder.\n---\nNothing.\n");
});
beforeAll(() => {
  // Version 2 of the bundle no longer includes example-mcp. Installs keep the v1 membership until they are updated.
  kitV2 = mkdtempSync(join(tmpdir(), "botyard-grants-catalog-"));
  mkdirSync(join(kitV2, "example-mcp"));
  writeFileSync(join(kitV2, "example-mcp", "item.json"), JSON.stringify(items["example-mcp"]));
  writeSkill(kitV2, "other-skill");
  mkdirSync(join(kitV2, "example-kit"));
  writeFileSync(join(kitV2, "example-kit", "item.json"), JSON.stringify({ ...items["example-kit"], version: "2.0.0", bundle: { items: ["other-skill"] } }));
  // The bundle withdrawn from the catalog altogether.
  mcpOnly = mkdtempSync(join(tmpdir(), "botyard-grants-catalog-"));
  mkdirSync(join(mcpOnly, "example-mcp"));
  writeFileSync(join(mcpOnly, "example-mcp", "item.json"), JSON.stringify(items["example-mcp"]));
});
afterAll(() => {
  rmSync(kitV2, { recursive: true, force: true });
  rmSync(mcpOnly, { recursive: true, force: true });
  rmSync(full, { recursive: true, force: true });
  rmSync(withoutMcp, { recursive: true, force: true });
});

let apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps) await app.close();
  apps = [];
});

async function setup(catalogDir = full, stores = { docs: new MemoryDocumentStore(), objects: new MemoryObjectStore() }) {
  const app = await createTestApp({
    modules: [createMarketplaceModule({ catalogDir, refreshOnStartup: false })],
    ...stores,
    testViewers: true,
    testDefaultViewer: null,
    config: { env: { NODE_ENV: "test" } },
  });
  apps.push(app);
  await app.ctx.docs.put(keys.workspace, keys.bot("bot_a"), { id: "bot_a", createdBy: "alice" });
  await app.ctx.docs.put(keys.workspace, keys.bot("bot_b"), { id: "bot_b", createdBy: "bob" });
  for (const person of [alice, bob, admin]) await app.ctx.docs.put(keys.workspace, keys.user(person.userId), { id: person.userId, role: person.role });
  const call = async (method: string, path: string, as: Viewer, body?: unknown) => {
    const res = await app.app.request(`/api/${path}`, {
      method,
      headers: { [TEST_VIEWER_HEADER]: JSON.stringify(as), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  /** The API key each bot's copy of example-mcp would start with, or null when the bot does not get it. */
  const keyOn = async (botId: string) => {
    const server = (await app.ctx.services.capabilities!.forBot(botId)).mcpServers.find((s) => s.itemId === "example-mcp");
    return server ? (server.spec.transport === "stdio" ? server.spec.env.API_KEY : "http") : null;
  };
  const record = async () => (await app.ctx.docs.get<Record<string, any>>(keys.workspace, keys.install("example-mcp")))?.data;
  return { app, call, keyOn, record, stores };
}

describe("removing a direct install that a bundle also grants", () => {
  it("as the owner (an admin): returns 200, keeps the item and its secret on the bundle's bots, and deletes both with the bundle", async () => {
    const { call, keyOn, record } = await setup();
    expect((await call("PUT", "installs/example-mcp", admin, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    expect((await call("PUT", "installs/example-kit", admin, { botIds: "all" })).status).toBe(200);
    // The bundle left the direct install's own record alone, and reaches every bot through it.
    expect(await record()).toMatchObject({ botIds: ["bot_a"], installedBy: "boss" });
    expect((await record())!.viaBundle).toBeUndefined();
    expect([await keyOn("bot_a"), await keyOn("bot_b")]).toEqual([SECRET, SECRET]);

    const removed = await call("DELETE", "installs/example-mcp", admin);
    expect(removed).toEqual({ status: 200, body: { ok: true } });
    // What the web client must say: still on all bots through the bundle, secret kept.
    expect(await record()).toMatchObject({ viaBundle: "example-kit", botIds: "all", installedBy: "boss" });
    expect(Object.keys((await record())!.secretsEnc)).toEqual(["EXAMPLE_API_KEY"]);
    expect([await keyOn("bot_a"), await keyOn("bot_b")]).toEqual([SECRET, SECRET]);
    const listed = (await call("GET", "installs", admin)).body.items;
    expect(listed.find((i: any) => i.itemId === "example-mcp")).toMatchObject({ viaBundle: "example-kit", secretNames: ["EXAMPLE_API_KEY"] });
    expect(JSON.stringify(listed)).not.toContain(SECRET);

    // A record the bundle holds cannot be removed on its own; the bundle can.
    expect((await call("DELETE", "installs/example-mcp", admin)).body.error.code).toBe("installed_by_bundle");
    expect((await call("DELETE", "installs/example-kit", admin)).status).toBe(200);
    expect(await record()).toBeUndefined();
    expect([await keyOn("bot_a"), await keyOn("bot_b")]).toEqual([null, null]);
  });

  it("as a member under an admin's bundle: their own removal leaves the admin's grant, which only the admin can remove", async () => {
    const { call, keyOn, record } = await setup();
    expect((await call("PUT", "installs/example-mcp", alice, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    expect((await call("PUT", "installs/example-kit", admin, { botIds: "all" })).status).toBe(200);
    expect((await call("DELETE", "installs/example-mcp", bob)).body.error.code).toBe("not_owner");

    expect((await call("DELETE", "installs/example-mcp", alice)).status).toBe(200);
    expect(await record()).toMatchObject({ viaBundle: "example-kit", botIds: "all", installedBy: "alice" });
    expect([await keyOn("bot_a"), await keyOn("bot_b")]).toEqual([SECRET, SECRET]);
    // Another person's install stays: a member cannot remove the admin's bundle.
    const denied = await call("DELETE", "installs/example-kit", alice);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("not_owner");
    expect((await call("GET", "installs", alice)).body.items.map((i: any) => i.itemId)).toEqual(["example-kit", "example-mcp"]);

    expect((await call("DELETE", "installs/example-kit", admin)).status).toBe(200);
    expect(await record()).toBeUndefined();
    expect(await keyOn("bot_b")).toBeNull();
  });

  it("removes the item and its secret outright when no bundle grants it", async () => {
    const { call, keyOn, record } = await setup();
    expect((await call("PUT", "installs/example-mcp", alice, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    expect(await keyOn("bot_a")).toBe(SECRET);
    expect((await call("DELETE", "installs/example-mcp", alice)).status).toBe(200);
    expect(await record()).toBeUndefined();
    expect(await keyOn("bot_a")).toBeNull();
  });
});

describe("an installed item that left the catalog", () => {
  it("keeps working, is listed in installs, answers 404 for details, and its installer can uninstall it", async () => {
    const first = await setup();
    expect((await first.call("PUT", "installs/example-mcp", alice, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    await first.app.close();
    apps = [];

    const { call, keyOn, record } = await setup(withoutMcp, first.stores);
    expect((await call("GET", "marketplace/items/example-mcp", alice)).status).toBe(404);
    expect((await call("GET", "installs", alice)).body.items.map((i: any) => i.itemId)).toEqual(["example-mcp"]);
    expect(await keyOn("bot_a")).toBe(SECRET);
    // Changing it needs the catalog entry; removing it does not.
    expect((await call("PUT", "installs/example-mcp", alice, { botIds: ["bot_a"] })).status).toBe(404);
    expect((await call("DELETE", "installs/example-mcp", bob)).body.error.code).toBe("not_owner");
    expect((await call("DELETE", "installs/example-mcp", alice)).status).toBe(200);
    expect(await record()).toBeUndefined();
    expect(await keyOn("bot_a")).toBeNull();
  });
});

describe("GET /api/installs/:itemId/grants", () => {
  it("previews the hand-back from the installed bundle snapshot, even after the catalog's next bundle version drops the item", async () => {
    const first = await setup();
    expect((await first.call("PUT", "installs/example-mcp", admin, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    expect((await first.call("PUT", "installs/example-kit", admin, { botIds: "all" })).status).toBe(200);
    await first.app.close();
    apps = [];

    const { app, call, keyOn, record } = await setup(kitV2, first.stores);
    // The catalog now says the bundle does not contain it; the installed v1 snapshot does.
    expect((await call("GET", "marketplace/items/example-kit", admin)).body.bundle.items).toEqual(["other-skill"]);
    const report = (await call("GET", "installs/example-mcp/grants", admin)).body;
    expect(report.grants).toEqual([
      { kind: "direct", botIds: ["bot_a"], installedBy: "boss" },
      { kind: "bundle", bundleId: "example-kit", botIds: "all", installedBy: "boss" },
    ]);
    expect(report.reach).toBe("all");
    expect(report.names).toMatchObject({ "example-mcp": "Example MCP", "example-kit": "Example kit" });
    expect(report.uninstall).toEqual({
      allowed: true,
      effects: [{
        itemId: "example-mcp", type: "mcp", before: "all", after: "all",
        grantsAfter: [{ kind: "bundle", bundleId: "example-kit", botIds: "all", installedBy: "boss" }],
        secretsKept: ["EXAMPLE_API_KEY"], secretsDeleted: [],
      }],
    });
    expect(JSON.stringify(report)).not.toContain(SECRET);

    // The real removal does what the preview said, for existing bots and bots created later.
    expect((await call("DELETE", "installs/example-mcp", admin)).status).toBe(200);
    await app.ctx.docs.put(keys.workspace, keys.bot("bot_later"), { id: "bot_later", createdBy: "boss" });
    expect([await keyOn("bot_a"), await keyOn("bot_later")]).toEqual([SECRET, SECRET]);
    expect(await record()).toMatchObject({ viaBundle: "example-kit", botIds: "all" });
    const after = (await call("GET", "installs/example-mcp/grants", admin)).body;
    expect(after.grants).toEqual([{ kind: "bundle", bundleId: "example-kit", botIds: "all", installedBy: "boss" }]);
    expect(after.uninstall).toMatchObject({ allowed: false, code: "installed_by_bundle" });
  });

  it("previews a bundle removal: members removed with their secrets, and the item's own install kept", async () => {
    const { call } = await setup();
    expect((await call("PUT", "installs/example-kit", admin, { botIds: "all", secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    let preview = (await call("GET", "installs/example-kit/grants", admin)).body.uninstall;
    expect(preview.effects.map((e: any) => [e.itemId, e.after, e.secretsDeleted])).toEqual([
      ["example-kit", null, []],
      ["example-mcp", null, ["EXAMPLE_API_KEY"]],
    ]);
    // With its own install on bot_a, the member stays there (with its secret) when the bundle goes.
    expect((await call("PUT", "installs/example-mcp", admin, { botIds: ["bot_a"] })).status).toBe(200);
    preview = (await call("GET", "installs/example-kit/grants", admin)).body.uninstall;
    expect(preview.effects[1]).toMatchObject({ itemId: "example-mcp", before: "all", after: ["bot_a"], secretsKept: ["EXAMPLE_API_KEY"], secretsDeleted: [] });
  });

  it("says who may not uninstall, and answers 404 for an item that is not installed", async () => {
    const { call } = await setup();
    expect((await call("GET", "installs/example-mcp/grants", alice)).status).toBe(404);
    expect((await call("PUT", "installs/example-mcp", alice, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    const asBob = (await call("GET", "installs/example-mcp/grants", bob)).body;
    expect(asBob.uninstall).toMatchObject({ allowed: false, code: "not_owner" });
    expect(asBob.install.secretNames).toEqual(["EXAMPLE_API_KEY"]);
  });

  it("uses a withdrawn bundle's installed membership and name", async () => {
    const first = await setup();
    expect((await first.call("PUT", "installs/example-mcp", admin, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    expect((await first.call("PUT", "installs/example-kit", admin, { botIds: "all" })).status).toBe(200);
    await first.app.close();
    apps = [];

    const { call, keyOn } = await setup(mcpOnly, first.stores);
    expect((await call("GET", "marketplace/items/example-kit", admin)).status).toBe(404);
    const report = (await call("GET", "installs/example-mcp/grants", admin)).body;
    expect(report.names["example-kit"]).toBe("Example kit");
    expect(report.delisted).toEqual(["example-kit"]);
    expect(report.uninstall.effects[0]).toMatchObject({ after: "all", secretsKept: ["EXAMPLE_API_KEY"], secretsDeleted: [] });
    expect((await call("DELETE", "installs/example-mcp", admin)).status).toBe(200);
    expect(await keyOn("bot_b")).toBe(SECRET);
    // The withdrawn bundle is still installed and can be uninstalled, which removes the item and its secret.
    const bundleReport = (await call("GET", "installs/example-kit/grants", admin)).body;
    expect(bundleReport.uninstall.effects.map((e: any) => [e.itemId, e.after, e.secretsDeleted])).toEqual([
      ["example-kit", null, []],
      ["example-mcp", null, ["EXAMPLE_API_KEY"]],
    ]);
    expect((await call("DELETE", "installs/example-kit", admin)).status).toBe(200);
    expect(await keyOn("bot_b")).toBeNull();
    expect((await call("GET", "installs/example-mcp/grants", admin)).status).toBe(404);
  });

  it("is re-read after the uninstall: a grant added after the preview keeps the item and its secret", async () => {
    const { call, keyOn } = await setup();
    expect((await call("PUT", "installs/example-mcp", alice, { botIds: ["bot_a"], secrets: { EXAMPLE_API_KEY: SECRET } })).status).toBe(200);
    const preview = (await call("GET", "installs/example-mcp/grants", alice)).body.uninstall;
    expect(preview.effects[0]).toMatchObject({ after: null, secretsDeleted: ["EXAMPLE_API_KEY"] });
    // Between the preview and the confirmation, an admin installs a bundle that includes it.
    expect((await call("PUT", "installs/example-kit", admin, { botIds: "all" })).status).toBe(200);
    expect((await call("DELETE", "installs/example-mcp", alice)).status).toBe(200);
    // The preview no longer holds: the server's current answer is what the client reports.
    const now = await call("GET", "installs/example-mcp/grants", alice);
    expect(now.status).toBe(200);
    expect(now.body.grants).toEqual([{ kind: "bundle", bundleId: "example-kit", botIds: "all", installedBy: "boss" }]);
    expect(now.body.install.secretNames).toEqual(["EXAMPLE_API_KEY"]);
    expect([await keyOn("bot_a"), await keyOn("bot_b")]).toEqual([SECRET, SECRET]);
  });
});
