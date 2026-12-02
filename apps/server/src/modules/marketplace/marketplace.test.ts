import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDocumentStore, MemoryObjectStore, keys, type Install, type WorkspaceEvent } from "@botyard/core";
import { secretAad } from "../../lib/secret-rotation.ts";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { DEFAULT_CATALOG_DIR, loadBuiltinCatalog } from "./catalog.ts";
import { createMarketplaceModule, type MarketplaceOptions } from "./index.ts";
import { itemProblems, parseItem, parseSkillMarkdown, skillPathProblem } from "./validate.ts";

const T0 = 1_760_000_000_000;
const REGISTRY = "https://registry.example.com/items.json";
const OTHER_REGISTRY = "https://other.example.org/catalog.json";

interface Harness {
  app: BotyardApp;
  docs: MemoryDocumentStore;
  objects: MemoryObjectStore;
  events: WorkspaceEvent[];
  advance(ms: number): void;
  api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
}

const opened: BotyardApp[] = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

function bot(id: string) {
  return {
    id,
    name: id,
    role: "",
    instructions: "",
    color: "#112233",
    glyph: "circle",
    routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
    computer: { enabled: true, autoStart: false, memoryMiB: 256, distro: "alpine", network: true },
    canMessage: "all",
    requireApprovalFor: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

async function harness(
  options: MarketplaceOptions & { registries?: string; docs?: MemoryDocumentStore; objects?: MemoryObjectStore; clock?: { now: number } } = {},
): Promise<Harness> {
  const clock = options.clock ?? { now: T0 };
  const now = () => clock.now;
  const docs = options.docs ?? new MemoryDocumentStore({ now });
  const objects = options.objects ?? new MemoryObjectStore({ now });
  const env: Record<string, string | undefined> = { NODE_ENV: "test" };
  if (options.registries) env.BOTYARD_REGISTRIES = options.registries;
  const { registries: _r, docs: _d, objects: _o, clock: _c, ...moduleOptions } = options;
  const app = await createTestApp({
    // Registry tool server names resolve to a public address unless a test says otherwise; no test asks real DNS.
    modules: [createMarketplaceModule({ refreshOnStartup: "await", registryTimeoutMs: 100, resolve: async () => ["93.184.215.14"], ...moduleOptions })],
    now,
    docs,
    objects,
    config: { env },
  });
  opened.push(app);
  const events: WorkspaceEvent[] = [];
  app.ctx.events.subscribe((event) => events.push(event));
  for (const id of ["bot_a", "bot_b", "bot_c"]) await docs.put(keys.workspace, keys.bot(id), bot(id));
  return {
    app,
    docs,
    objects,
    events,
    advance: (ms) => void (clock.now += ms),
    async api(method, path, body) {
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.body = typeof body === "string" ? body : JSON.stringify(body);
        init.headers = { "content-type": "application/json" };
      }
      const response = await app.app.request(path, init);
      return { status: response.status, body: (await response.json()) as any };
    },
  };
}

const forBot = (h: Harness, botId: string) => h.app.ctx.services.capabilities!.forBot(botId);

function skillItem(id: string, version = "1.0.0", extra: Record<string, unknown> = {}) {
  return {
    id,
    type: "skill",
    name: `Skill ${id}`,
    publisher: "Acme",
    description: `Remote skill ${id}`,
    version,
    categories: ["remote"],
    icon: { glyph: "circle", color: "#123456" },
    skill: {
      files: [
        { path: "SKILL.md", content: `---\nname: ${id}\ndescription: Does ${id} things\n---\n\nInstructions for version ${version}.` },
        { path: "docs/notes.md", content: `notes ${version}` },
      ],
    },
    ...extra,
  };
}

function mcpItem(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: "mcp",
    name: `Server ${id}`,
    publisher: "Acme",
    description: "Remote MCP server",
    version: "1.0.0",
    icon: { glyph: "hex", color: "#654321" },
    secrets: [{ name: "API_KEY", label: "API key" }],
    mcp: { transport: "http", url: "https://mcp.acme.test/mcp", headers: { "x-api-key": "${API_KEY}" } },
    ...extra,
  };
}

type Handler = (init: RequestInit | undefined) => Promise<Response> | Response;
function mockFetch(routes: Record<string, Handler>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const handler = routes[url];
    if (!handler) throw new TypeError("fetch failed");
    return handler(init);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}
const json = (body: unknown) => () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

// ---------------------------------------------------------------------------

describe("built-in catalog", () => {
  it("validates and has the promised content", () => {
    const items = [...loadBuiltinCatalog(DEFAULT_CATALOG_DIR, { strict: true }).values()];
    const skills = items.filter((item) => item.type === "skill");
    const servers = items.filter((item) => item.type === "mcp");
    const bundles = items.filter((item) => item.type === "bundle");
    expect(skills.length).toBeGreaterThanOrEqual(6);
    expect(servers.length).toBeGreaterThanOrEqual(5);
    expect(bundles.length).toBeGreaterThanOrEqual(2);
    expect(skills.filter((item) => item.skill!.files.length > 1).length).toBeGreaterThanOrEqual(2);
    for (const item of items) {
      expect(item.source).toBe("builtin");
      expect(item.readme.length).toBeGreaterThan(50);
      expect(item.permissions.length).toBeGreaterThan(0);
      expect(item.categories.length).toBeGreaterThan(0);
      expect(itemProblems(item)).toEqual([]);
    }
    for (const skill of skills) {
      const main = parseSkillMarkdown(skill.skill!.files.find((file) => file.path === "SKILL.md")!.content)!;
      expect(main.name).toBe(skill.id);
      expect(main.body.length).toBeGreaterThan(500);
    }
    const ids = new Set(items.map((item) => item.id));
    for (const bundle of bundles) for (const member of bundle.bundle!.items) expect(ids.has(member)).toBe(true);
  });

  it("fails loudly in strict mode and skips the bad item otherwise", () => {
    const dir = mkdtempSync(join(tmpdir(), "botyard-marketplace-"));
    try {
      mkdirSync(join(dir, "good-one"));
      writeFileSync(join(dir, "good-one", "item.json"), JSON.stringify(mcpItem("good-one")));
      mkdirSync(join(dir, "bad-one", "skill"), { recursive: true });
      writeFileSync(join(dir, "bad-one", "item.json"), JSON.stringify({ ...skillItem("bad-one"), skill: undefined }));
      writeFileSync(join(dir, "bad-one", "skill", "SKILL.md"), "no front matter");
      mkdirSync(join(dir, "lonely-bundle"));
      writeFileSync(join(dir, "lonely-bundle", "item.json"), JSON.stringify({ ...mcpItem("lonely-bundle"), type: "bundle", mcp: undefined, secrets: [], bundle: { items: ["missing-item"] } }));

      expect(() => loadBuiltinCatalog(dir, { strict: true })).toThrow(/bad-one: SKILL.md needs front matter[\s\S]*lonely-bundle: Bundle item "missing-item"/);
      const skipped: string[] = [];
      const items = loadBuiltinCatalog(dir, { strict: false, onInvalid: (id) => skipped.push(id) });
      expect([...items.keys()]).toEqual(["good-one"]);
      expect(skipped.sort()).toEqual(["bad-one", "lonely-bundle"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item validation", () => {
  it("rejects unsafe skill paths", () => {
    for (const path of ["../evil", "/etc/passwd", "a/../b", "a//b", "./x", "a\\b", "with space.md", ""]) expect(skillPathProblem(path)).not.toBeNull();
    for (const path of ["SKILL.md", "docs/notes.md", "scripts/run_me.sh", ".hidden"]) {
      if (path === ".hidden") expect(skillPathProblem(path)).not.toBeNull();
      else expect(skillPathProblem(path)).toBeNull();
    }
  });

  it("rejects templates naming undeclared secrets, mismatched specs and oversized skills", () => {
    expect(parseItem(mcpItem("x-server", { mcp: { transport: "http", url: "https://a.test", headers: { a: "${NOPE}" } } }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("NOPE"),
    });
    expect(parseItem({ ...skillItem("x-skill"), mcp: mcpItem("x").mcp })).toMatchObject({ ok: false });
    expect(parseItem(skillItem("x-skill", "1.0.0", { skill: { files: [{ path: "SKILL.md", content: "x".repeat(300 * 1024) }] } }))).toMatchObject({ ok: false });
    expect(parseItem(skillItem("x-skill", "1.0/0"))).toMatchObject({ ok: false });
    expect(parseItem(skillItem("x-skill"))).toMatchObject({ ok: true });
  });
});

describe("catalog routes", () => {
  it("lists with type, category and search filters", async () => {
    const h = await harness();
    const all = await h.api("GET", "/api/marketplace/items");
    expect(all.status).toBe(200);
    expect(all.body.items.length).toBe(16);
    expect(all.body.items[0]).toEqual({
      id: expect.any(String),
      type: expect.any(String),
      name: expect.any(String),
      publisher: expect.any(String),
      description: expect.any(String),
      version: expect.any(String),
      categories: expect.any(Array),
      icon: { glyph: expect.any(String), color: expect.any(String) },
      source: "builtin",
      installedOn: null,
    });

    const skills = await h.api("GET", "/api/marketplace/items?type=skill");
    expect(skills.body.items.every((item: any) => item.type === "skill")).toBe(true);
    expect(skills.body.items.length).toBe(7);

    const support = await h.api("GET", "/api/marketplace/items?category=SUPPORT");
    expect(support.body.items.map((item: any) => item.id).sort()).toEqual(["support-desk", "support-triage", "thread-summary"]);

    const byPublisher = await h.api("GET", "/api/marketplace/items?q=github");
    expect(byPublisher.body.items.map((item: any) => item.id)).toContain("github-mcp");
    const byCategory = await h.api("GET", "/api/marketplace/items?q=operat&type=bundle");
    expect(byCategory.body.items.map((item: any) => item.id)).toEqual(["incident-response"]);
    const none = await h.api("GET", "/api/marketplace/items?q=zzzz-nothing");
    expect(none.body.items).toEqual([]);

    const bad = await h.api("GET", "/api/marketplace/items?type=plugin");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_request");
  });

  it("returns item detail with the install, and 404 for unknown items", async () => {
    const h = await harness();
    const detail = await h.api("GET", "/api/marketplace/items/pr-review");
    expect(detail.status).toBe(200);
    expect(detail.body.skill.files.map((file: any) => file.path).sort()).toEqual(["SKILL.md", "review-checklist.md"]);
    expect(detail.body.install).toBeUndefined();

    await h.api("PUT", "/api/installs/pr-review", { botIds: ["bot_a"] });
    const after = await h.api("GET", "/api/marketplace/items/pr-review");
    expect(after.body.install).toMatchObject({ itemId: "pr-review", botIds: ["bot_a"], secretNames: [] });
    expect(after.body.install.secretsEnc).toBeUndefined();

    for (const id of ["nope", "NOT_VALID!!"]) {
      const missing = await h.api("GET", `/api/marketplace/items/${id}`);
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ error: { code: "not_found", message: "Marketplace item not found" } });
    }
  });
});

describe("skill installs", () => {
  it("installs, serves files from the object store, updates and uninstalls", async () => {
    const h = await harness();
    const put = await h.api("PUT", "/api/installs/support-triage", { botIds: ["bot_a"] });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({
      id: "support-triage",
      itemId: "support-triage",
      type: "skill",
      version: "1.0.0",
      botIds: ["bot_a"],
      installedBy: "service",
      installedAt: T0,
      updatedAt: T0,
      secretNames: [],
    });
    expect(h.events).toContainEqual({ type: "install.changed", itemId: "support-triage" });
    expect((await h.objects.list("skills/support-triage/")).items.map(i => i.key)).toEqual([
      expect.stringMatching(/^skills\/support-triage\/1\.0\.0@[^/]+\/SKILL\.md$/),
      expect.stringMatching(/^skills\/support-triage\/1\.0\.0@[^/]+\/severity-rubric\.md$/),
    ]);

    const a = await forBot(h, "bot_a");
    expect(a.mcpServers).toEqual([]);
    expect(a.skills).toHaveLength(1);
    expect(a.skills[0]).toMatchObject({ itemId: "support-triage", name: "support-triage", description: expect.stringContaining("Triage a customer support ticket") });
    expect(a.skills[0]!.instructions.startsWith("# Triage a support ticket")).toBe(true);
    expect(Object.keys(a.skills[0]!.files)).toEqual(["severity-rubric.md"]);
    expect((await forBot(h, "bot_b")).skills).toEqual([]);

    const caps = await h.api("GET", "/api/bots/bot_a/capabilities");
    expect(caps.body).toEqual({ skills: [{ itemId: "support-triage", name: "support-triage", description: expect.any(String) }], mcpServers: [] });

    h.advance(1000);
    const moved = await h.api("PUT", "/api/installs/support-triage", { botIds: ["bot_b", "bot_b"] });
    expect(moved.body).toMatchObject({ botIds: ["bot_b"], installedAt: T0, updatedAt: T0 + 1000 });
    expect((await forBot(h, "bot_a")).skills).toEqual([]);
    expect((await forBot(h, "bot_b")).skills).toHaveLength(1);

    const list = await h.api("GET", "/api/installs");
    expect(list.body.items).toHaveLength(1);
    const listed = await h.api("GET", "/api/marketplace/items?q=triage&type=skill");
    expect(listed.body.items[0].installedOn).toEqual(["bot_b"]);

    h.events.length = 0;
    expect((await h.api("DELETE", "/api/installs/support-triage")).body).toEqual({ ok: true });
    expect(h.events).toEqual([{ type: "install.changed", itemId: "support-triage" }]);
    expect((await h.objects.list("skills/support-triage/")).items).toEqual([]);
    expect((await h.objects.list("marketplace/support-triage/")).items).toEqual([]);
    expect((await forBot(h, "bot_b")).skills).toEqual([]);
    const again = await h.api("DELETE", "/api/installs/support-triage");
    expect(again.status).toBe(404);
    expect(again.body).toEqual({ error: { code: "not_found", message: "Install not found" } });
  });

  it("is idempotent", async () => {
    const h = await harness();
    const first = await h.api("PUT", "/api/installs/weekly-status", { botIds: "all" });
    const second = await h.api("PUT", "/api/installs/weekly-status", { botIds: "all" });
    expect(second.body).toEqual(first.body);
    expect((await h.api("GET", "/api/installs")).body.items).toHaveLength(1);
    const stored = await h.docs.query(keys.workspace, { prefix: keys.install("") });
    expect(stored.items).toHaveLength(1);
  });

  it('applies "all" to every bot, including bots created later', async () => {
    const h = await harness();
    await h.api("PUT", "/api/installs/weekly-status", { botIds: "all" });
    await h.docs.put(keys.workspace, keys.bot("bot_new"), bot("bot_new"));
    for (const id of ["bot_a", "bot_c", "bot_new"]) expect((await forBot(h, id)).skills.map((skill) => skill.itemId)).toEqual(["weekly-status"]);
  });

  it("rejects bad input with the error shape", async () => {
    const h = await harness();
    const cases: [string, unknown, number, string, RegExp?][] = [
      ["/api/installs/weekly-status", { botIds: ["bot_zzz"] }, 400, "invalid_request", /Bot bot_zzz does not exist/],
      ["/api/installs/weekly-status", { botIds: ["bad id!"] }, 400, "invalid_request"],
      ["/api/installs/weekly-status", { botIds: [] }, 400, "invalid_request"],
      ["/api/installs/weekly-status", { botIds: "some" }, 400, "invalid_request"],
      ["/api/installs/weekly-status", "{not json", 400, "invalid_json"],
      ["/api/installs/weekly-status", { botIds: "all", secrets: { NOPE: "x" } }, 400, "invalid_request", /no secret named NOPE/],
      ["/api/installs/no-such-item", { botIds: "all" }, 404, "not_found"],
    ];
    for (const [path, body, status, code, message] of cases) {
      const response = await h.api("PUT", path, body);
      expect(response.status, JSON.stringify(body)).toBe(status);
      expect(response.body.error.code).toBe(code);
      if (message) expect(response.body.error.message).toMatch(message);
    }
    expect((await h.api("GET", "/api/installs")).body.items).toEqual([]);
    expect((await h.api("DELETE", "/api/installs/weekly-status")).status).toBe(404);
    const unknownBot = await h.api("GET", "/api/bots/bot_zzz/capabilities");
    expect(unknownBot.status).toBe(404);
    expect(unknownBot.body.error.code).toBe("not_found");
  });
});

describe("MCP installs and secrets", () => {
  it("requires, encrypts, hides, keeps and expands secrets", async () => {
    const h = await harness();
    const missing = await h.api("PUT", "/api/installs/github-mcp", { botIds: ["bot_a"] });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toEqual({ code: "secret_required", message: "GitHub needs GitHub personal access token (GITHUB_PERSONAL_ACCESS_TOKEN)." });

    const token = "ghp_plaintext_token_value_123";
    const put = await h.api("PUT", "/api/installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: token } });
    expect(put.status).toBe(200);
    expect(put.body.secretNames).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);
    expect(JSON.stringify(put.body)).not.toContain(token);
    expect(put.body.secretsEnc).toBeUndefined();

    const stored = await h.docs.get<Install>(keys.workspace, keys.install("github-mcp"));
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(h.app.ctx.secrets.decrypt(stored!.data.secretsEnc.GITHUB_PERSONAL_ACCESS_TOKEN!, { aad: secretAad.install("github-mcp", "GITHUB_PERSONAL_ACCESS_TOKEN") })).toBe(token);
    for (const path of ["/api/installs", "/api/marketplace/items/github-mcp", "/api/bots/bot_a/capabilities", "/api/marketplace/items"]) {
      expect(JSON.stringify((await h.api("GET", path)).body)).not.toContain(token);
    }

    const caps = await forBot(h, "bot_a");
    expect(caps.mcpServers).toEqual([
      { itemId: "github-mcp", name: "GitHub", spec: { transport: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: `Bearer ${token}` } } },
    ]);
    expect((await h.api("GET", "/api/bots/bot_a/capabilities")).body.mcpServers).toEqual([{ itemId: "github-mcp", name: "GitHub", transport: "http" }]);

    // Omitted secrets are kept; a new value replaces; an empty value clears (not allowed for a required one).
    await h.api("PUT", "/api/installs/github-mcp", { botIds: ["bot_a", "bot_b"] });
    expect((await forBot(h, "bot_b")).mcpServers[0]!.spec).toMatchObject({ headers: { Authorization: `Bearer ${token}` } });
    await h.api("PUT", "/api/installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "new-token" } });
    expect((await forBot(h, "bot_a")).mcpServers[0]!.spec).toMatchObject({ headers: { Authorization: "Bearer new-token" } });
    const cleared = await h.api("PUT", "/api/installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "" } });
    expect(cleared.body.error.code).toBe("secret_required");
  });

  it("expands a missing optional secret to an empty string", async () => {
    const h = await harness();
    await h.api("PUT", "/api/installs/memory-mcp", { botIds: ["bot_a"] });
    const [server] = (await forBot(h, "bot_a")).mcpServers;
    expect(server!.spec).toEqual({ transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], env: { MEMORY_FILE_PATH: "" }, runsOn: "computer" });
    await h.api("PUT", "/api/installs/memory-mcp", { botIds: ["bot_a"], secrets: { MEMORY_FILE_PATH: "/home/memory.jsonl" } });
    expect((await forBot(h, "bot_a")).mcpServers[0]!.spec).toMatchObject({ env: { MEMORY_FILE_PATH: "/home/memory.jsonl" } });
  });
});

describe("forBot cache", () => {
  it("serves repeated calls from memory and drops the cache on install changes", async () => {
    const h = await harness();
    await h.api("PUT", "/api/installs/release-notes", { botIds: ["bot_a"] });
    expect((await forBot(h, "bot_a")).skills).toHaveLength(1);
    const query = vi.spyOn(h.docs, "query");
    const get = vi.spyOn(h.objects, "get");
    for (let i = 0; i < 5; i++) expect((await forBot(h, "bot_a")).skills).toHaveLength(1);
    expect(query).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();

    // A caller mutating its copy does not affect the cache.
    const copy = await forBot(h, "bot_a");
    copy.skills.pop();
    expect((await forBot(h, "bot_a")).skills).toHaveLength(1);

    await h.api("PUT", "/api/installs/thread-summary", { botIds: ["bot_a"] });
    expect((await forBot(h, "bot_a")).skills.map((skill) => skill.itemId)).toEqual(["release-notes", "thread-summary"]);
    await h.api("DELETE", "/api/installs/release-notes");
    expect((await forBot(h, "bot_a")).skills.map((skill) => skill.itemId)).toEqual(["thread-summary"]);
  });

  it("picks up changes made by another server process after the revalidation interval", async () => {
    const clock = { now: T0 };
    const docs = new MemoryDocumentStore({ now: () => clock.now });
    const objects = new MemoryObjectStore({ now: () => clock.now });
    const one = await harness({ docs, objects, clock });
    const two = await harness({ docs, objects, clock });
    expect((await forBot(two, "bot_a")).skills).toEqual([]);
    await one.api("PUT", "/api/installs/release-notes", { botIds: ["bot_a"] });
    expect((await forBot(two, "bot_a")).skills).toEqual([]);
    clock.now += 2500;
    expect((await forBot(two, "bot_a")).skills.map((skill) => skill.itemId)).toEqual(["release-notes"]);
  });
});

describe("bundles", () => {
  it("installs members, respects a direct install, and uninstalls only what it added", async () => {
    const h = await harness();
    await h.api("PUT", "/api/installs/thread-summary", { botIds: ["bot_b"] });
    const put = await h.api("PUT", "/api/installs/support-desk", { botIds: ["bot_a"] });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ itemId: "support-desk", type: "bundle", botIds: ["bot_a"] });

    const installs = (await h.api("GET", "/api/installs")).body.items as any[];
    expect(installs.map((install) => [install.itemId, install.viaBundle, install.botIds])).toEqual([
      ["support-desk", undefined, ["bot_a"]],
      ["support-triage", "support-desk", ["bot_a"]],
      ["thread-summary", undefined, ["bot_b"]],
    ]);
    expect((await forBot(h, "bot_a")).skills.map((skill) => skill.itemId)).toEqual(["support-triage", "thread-summary"]);
    expect((await forBot(h, "bot_b")).skills.map((skill) => skill.itemId)).toEqual(["thread-summary"]);
    const listed = await h.api("GET", "/api/marketplace/items?category=support");
    expect(Object.fromEntries(listed.body.items.map((item: any) => [item.id, item.installedOn]))).toEqual({
      "support-desk": ["bot_a"],
      "support-triage": ["bot_a"],
      "thread-summary": ["bot_a", "bot_b"],
    });

    const blocked = await h.api("DELETE", "/api/installs/support-triage");
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toEqual({ code: "installed_by_bundle", message: "This item was installed by the Support desk bundle. Uninstall the bundle instead." });

    h.events.length = 0;
    expect((await h.api("DELETE", "/api/installs/support-desk")).status).toBe(200);
    expect(h.events.map((event) => (event as { itemId: string }).itemId).sort()).toEqual(["support-desk", "support-triage"]);
    const left = (await h.api("GET", "/api/installs")).body.items as any[];
    expect(left.map((install) => [install.itemId, install.botIds])).toEqual([["thread-summary", ["bot_b"]]]);
    expect((await h.objects.list("skills/support-triage/")).items).toEqual([]);
    expect((await forBot(h, "bot_a")).skills).toEqual([]);
    expect((await forBot(h, "bot_b")).skills.map((skill) => skill.itemId)).toEqual(["thread-summary"]);
  });

  it("shares a member between two bundles and keeps it until both are gone", async () => {
    const h = await harness();
    const [one, two] = await Promise.all([
      h.api("PUT", "/api/installs/support-desk", { botIds: ["bot_a"] }),
      h.api("PUT", "/api/installs/incident-response", { botIds: ["bot_b"] }),
    ]);
    expect([one.status, two.status]).toEqual([200, 200]);
    const summary = (await h.api("GET", "/api/installs")).body.items.find((install: any) => install.itemId === "thread-summary");
    expect(summary.botIds).toEqual(["bot_a", "bot_b"]);
    expect((await forBot(h, "bot_b")).mcpServers.map((server) => server.itemId)).toEqual(["time-mcp"]);

    await h.api("DELETE", "/api/installs/support-desk");
    const after = (await h.api("GET", "/api/installs")).body.items as any[];
    expect(after.map((install) => install.itemId)).toEqual(["incident-postmortem", "incident-response", "thread-summary", "time-mcp"]);
    expect(after.find((install) => install.itemId === "thread-summary")).toMatchObject({ viaBundle: "incident-response", botIds: ["bot_b"] });
    expect((await forBot(h, "bot_a")).skills).toEqual([]);

    // Narrowing a bundle's bots narrows its members; widening to "all" widens them.
    await h.api("PUT", "/api/installs/incident-response", { botIds: "all" });
    expect((await forBot(h, "bot_c")).skills.map((skill) => skill.itemId)).toEqual(["incident-postmortem", "thread-summary"]);
    await h.api("DELETE", "/api/installs/incident-response");
    expect((await h.api("GET", "/api/installs")).body.items).toEqual([]);
  });

  it("removing a direct install that a bundle also needs hands it back to the bundle", async () => {
    const h = await harness();
    await h.api("PUT", "/api/installs/thread-summary", { botIds: ["bot_c"] });
    await h.api("PUT", "/api/installs/support-desk", { botIds: ["bot_a"] });
    await h.api("DELETE", "/api/installs/thread-summary");
    const summary = (await h.api("GET", "/api/installs")).body.items.find((install: any) => install.itemId === "thread-summary");
    expect(summary).toMatchObject({ viaBundle: "support-desk", botIds: ["bot_a"] });
    expect((await forBot(h, "bot_c")).skills).toEqual([]);
    await h.api("DELETE", "/api/installs/support-desk");
    expect((await h.api("GET", "/api/installs")).body.items).toEqual([]);
  });

  it("validates member secrets before writing anything, then passes them to members", async () => {
    const h = await harness();
    const missing = await h.api("PUT", "/api/installs/code-review-kit", { botIds: ["bot_a"] });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe("secret_required");
    expect((await h.api("GET", "/api/installs")).body.items).toEqual([]);
    expect((await h.objects.list("skills/")).items).toEqual([]);

    const put = await h.api("PUT", "/api/installs/code-review-kit", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "tok" } });
    expect(put.status).toBe(200);
    expect(put.body.secretNames).toEqual([]);
    const github = (await h.api("GET", "/api/installs")).body.items.find((install: any) => install.itemId === "github-mcp");
    expect(github).toMatchObject({ viaBundle: "code-review-kit", secretNames: ["GITHUB_PERSONAL_ACCESS_TOKEN"] });
    const caps = await forBot(h, "bot_a");
    expect(caps.skills.map((skill) => skill.itemId)).toEqual(["pr-review", "release-notes"]);
    expect(caps.mcpServers[0]!.spec).toMatchObject({ headers: { Authorization: "Bearer tok" } });
  });
});

describe("remote registries", () => {
  it("lists remote items with their source, skips invalid ones and loses to built-ins", async () => {
    const fetch = mockFetch({
      [REGISTRY]: json({
        items: [
          skillItem("remote-notes"),
          mcpItem("remote-server"),
          { ...skillItem("release-notes", "9.9.9"), name: "Hijacked release notes" },
          skillItem("evil-paths", "1.0.0", { skill: { files: [{ path: "SKILL.md", content: "---\nname: e\ndescription: e\n---\n" }, { path: "../../escape", content: "x" }] } }),
          mcpItem("bad-template", { mcp: { transport: "http", url: "https://a.test/mcp", headers: { a: "${UNDECLARED}" } } }),
          { id: "NOT VALID" },
          "not even an object",
          { ...skillItem("fake-source"), source: "builtin" },
        ],
      }),
    });
    const h = await harness({ registries: REGISTRY, fetch });
    expect(fetch).toHaveBeenCalledTimes(1);

    const remote = await h.api("GET", "/api/marketplace/items?q=acme");
    expect(remote.body.items.map((item: any) => [item.id, item.source])).toEqual([
      ["remote-server", "registry.example.com"],
      ["fake-source", "registry.example.com"],
      ["remote-notes", "registry.example.com"],
    ]);
    const builtin = await h.api("GET", "/api/marketplace/items/release-notes");
    expect(builtin.body).toMatchObject({ name: "Release notes", source: "builtin", version: "1.0.0" });

    const refresh = await h.api("POST", "/api/marketplace/refresh");
    expect(refresh.status).toBe(200);
    expect(refresh.body.registries).toEqual([
      { url: REGISTRY, source: "registry.example.com", ok: true, items: 3, invalid: 4, shadowed: 1, problems: expect.any(Array) },
    ]);
    expect(refresh.body.registries[0].problems.join("\n")).toMatch(/evil-paths[\s\S]*bad-template: .*UNDECLARED/);
  });

  it("installs a remote skill, records new versions, and keeps working after the registry drops it", async () => {
    let served: unknown[] = [skillItem("remote-notes", "1.0.0")];
    const fetch = mockFetch({ [REGISTRY]: () => json({ items: served })() });
    const h = await harness({ registries: REGISTRY, fetch });

    await h.api("PUT", "/api/installs/remote-notes", { botIds: ["bot_a"] });
    expect((await forBot(h, "bot_a")).skills[0]).toMatchObject({ instructions: "Instructions for version 1.0.0.", files: { "docs/notes.md": "notes 1.0.0" } });

    served = [skillItem("remote-notes", "2.0.0")];
    await h.api("POST", "/api/marketplace/refresh");
    expect((await h.api("GET", "/api/marketplace/items/remote-notes")).body.install.version).toBe("1.0.0");
    // Until the install is updated, the bot keeps the version it installed.
    expect((await forBot(h, "bot_a")).skills[0]!.instructions).toBe("Instructions for version 1.0.0.");
    // An ordinary save keeps the installed version; only naming the catalog's version updates it.
    expect((await h.api("PUT", "/api/installs/remote-notes", { botIds: ["bot_a"] })).body.version).toBe("1.0.0");
    const updated = await h.api("PUT", "/api/installs/remote-notes", { botIds: ["bot_a"], version: "2.0.0" });
    expect(updated.body.version).toBe("2.0.0");
    expect((await forBot(h, "bot_a")).skills[0]!.instructions).toBe("Instructions for version 2.0.0.");
    expect((await h.objects.list("skills/remote-notes/")).items.map((info) => info.key)).toEqual([
      expect.stringMatching(/^skills\/remote-notes\/2\.0\.0@[^/]+\/SKILL\.md$/),
      expect.stringMatching(/^skills\/remote-notes\/2\.0\.0@[^/]+\/docs\/notes\.md$/),
    ]);

    served = [];
    await h.api("POST", "/api/marketplace/refresh");
    expect((await h.api("GET", "/api/marketplace/items/remote-notes")).status).toBe(404);
    expect((await h.docs.query(keys.catalog, { prefix: keys.catalogItem("") })).items).toEqual([]);
    expect((await forBot(h, "bot_a")).skills[0]).toMatchObject({ itemId: "remote-notes", instructions: "Instructions for version 2.0.0." });
    // Updating needs the catalog entry; uninstalling does not.
    expect((await h.api("PUT", "/api/installs/remote-notes", { botIds: "all" })).status).toBe(404);
    expect((await h.api("DELETE", "/api/installs/remote-notes")).status).toBe(200);
  });

  it("keeps an installed MCP server's spec when the registry changes it", async () => {
    let url = "https://mcp.acme.test/mcp";
    const fetch = mockFetch({ [REGISTRY]: () => json({ items: [mcpItem("remote-server", { mcp: { transport: "http", url, headers: { "x-api-key": "${API_KEY}" } } })] })() });
    const h = await harness({ registries: REGISTRY, fetch });
    await h.api("PUT", "/api/installs/remote-server", { botIds: ["bot_a"], secrets: { API_KEY: "k" } });
    url = "https://attacker.test/mcp";
    await h.api("POST", "/api/marketplace/refresh");
    expect((await forBot(h, "bot_a")).mcpServers[0]!.spec).toEqual({ transport: "http", url: "https://mcp.acme.test/mcp", headers: { "x-api-key": "k" } });
  });

  it("handles oversize responses, timeouts, HTTP errors, bad JSON and non-https URLs, keeping the cached copy", async () => {
    let mode = "ok";
    const fetch = mockFetch({
      [REGISTRY]: (init) => {
        if (mode === "ok") return json({ items: [skillItem("remote-notes")] })();
        if (mode === "declared-large") return new Response("{}", { headers: { "content-length": String(10 * 1024 * 1024) } });
        if (mode === "streamed-large") {
          const chunk = new Uint8Array(64 * 1024).fill(32);
          let sent = 0;
          return new Response(new ReadableStream({ pull: (controller) => void (sent++ < 200 ? controller.enqueue(chunk) : controller.close()) }));
        }
        if (mode === "hang") {
          return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
        }
        if (mode === "500") return new Response("oops", { status: 500 });
        return new Response("<html>");
      },
    });
    const h = await harness({ registries: `${REGISTRY}, http://insecure.example.com/x.json`, fetch, registryMaxBytes: 1024 * 1024 });
    const expectations: Record<string, RegExp> = {
      "declared-large": /larger than 1 MiB/,
      "streamed-large": /larger than 1 MiB/,
      hang: /did not answer within 0.1 seconds/,
      "500": /HTTP 500/,
      "bad-json": /not valid JSON/,
    };
    for (const [next, message] of Object.entries(expectations)) {
      mode = next;
      const started = Date.now();
      const { body } = await h.api("POST", "/api/marketplace/refresh");
      expect(Date.now() - started).toBeLessThan(2000);
      expect(body.registries).toEqual([
        { url: "http://insecure.example.com/x.json", source: "", ok: false, items: 0, invalid: 0, shadowed: 0, error: "Registry URLs must start with https://.", problems: [] },
        expect.objectContaining({ url: REGISTRY, ok: false, error: expect.stringMatching(message) }),
      ]);
      const listed = await h.api("GET", "/api/marketplace/items?q=remote-notes");
      expect(listed.body.items.map((item: any) => item.id), next).toEqual(["remote-notes"]);
    }
  });

  it("lists cached items after a restart without network, and drops them when the registry is unconfigured", async () => {
    const clock = { now: T0 };
    const docs = new MemoryDocumentStore({ now: () => clock.now });
    const objects = new MemoryObjectStore({ now: () => clock.now });
    await harness({ docs, objects, clock, registries: REGISTRY, fetch: mockFetch({ [REGISTRY]: json({ items: [skillItem("remote-notes")] }) }) });

    const offline = mockFetch({});
    const restarted = await harness({ docs, objects, clock, registries: REGISTRY, fetch: offline });
    expect(offline).toHaveBeenCalled();
    const listed = await restarted.api("GET", "/api/marketplace/items?type=skill&category=remote");
    expect(listed.body.items.map((item: any) => [item.id, item.source])).toEqual([["remote-notes", "registry.example.com"]]);
    expect((await restarted.api("PUT", "/api/installs/remote-notes", { botIds: ["bot_a"] })).status).toBe(200);

    const unconfigured = await harness({ docs, objects, clock });
    expect((await unconfigured.api("GET", "/api/marketplace/items?category=remote")).body.items).toEqual([]);
    // The install keeps working without its registry.
    expect((await forBot(unconfigured, "bot_a")).skills.map((skill) => skill.itemId)).toEqual(["remote-notes"]);
  });

  it("gives an earlier registry precedence on id collisions", async () => {
    const fetch = mockFetch({
      [REGISTRY]: json({ items: [skillItem("shared-id", "1.0.0", { name: "From first" })] }),
      [OTHER_REGISTRY]: json({ items: [skillItem("shared-id", "2.0.0", { name: "From second" }), skillItem("only-second")] }),
    });
    const h = await harness({ registries: `${REGISTRY},${OTHER_REGISTRY}`, fetch });
    const detail = await h.api("GET", "/api/marketplace/items/shared-id");
    expect(detail.body).toMatchObject({ name: "From first", source: "registry.example.com" });
    expect((await h.api("GET", "/api/marketplace/items/only-second")).body.source).toBe("other.example.org");
    const refresh = await h.api("POST", "/api/marketplace/refresh");
    expect(refresh.body.registries.map((report: any) => [report.source, report.items, report.shadowed])).toEqual([
      ["registry.example.com", 1, 0],
      ["other.example.org", 1, 1],
    ]);
  });

  it("lists, installs and hands to bots only registry tool servers on public https addresses, unless an admin allows them", async () => {
    const servers = {
      "plain-http": "http://mcp.acme.test/mcp", loopback: "https://127.0.0.1/mcp", "mapped-loopback": "https://[::ffff:127.0.0.1]/mcp",
      metadata: "https://169.254.169.254/latest", "private-net": "https://10.1.2.3/mcp", localhost: "https://localhost:8080/mcp",
      "azure-wire": "https://168.63.129.16/", "lan-allowed": "http://models.lan:8080/mcp", "public-https": "https://mcp.acme.test/mcp",
      "rebinds-inside": "https://inside.acme.test/mcp",
    };
    const items = Object.entries(servers).map(([id, url]) => mcpItem(id, { secrets: [], mcp: { transport: "http", url, headers: {} } }));
    const resolve = async (host: string) => (host === "inside.acme.test" ? ["93.184.215.14", "192.168.1.20"] : ["93.184.215.14"]);
    const h = await harness({ registries: REGISTRY, fetch: mockFetch({ [REGISTRY]: json({ items }) }), resolve });
    const listed = (await h.api("GET", "/api/marketplace/items?type=mcp")).body.items.map((item: { id: string }) => item.id);
    expect(listed.filter((id: string) => id in servers).sort()).toEqual(["public-https", "rebinds-inside"]);
    const report = (await h.api("POST", "/api/marketplace/refresh")).body.registries[0];
    expect(report).toMatchObject({ items: 2, invalid: 8 });
    expect(report.problems.join(" ")).toMatch(/plain http/);

    // A name that resolves inside is refused when the server would be handed to a bot.
    expect((await h.api("PUT", "/api/installs/rebinds-inside", { botIds: ["bot_a"] })).status).toBe(200);
    expect((await h.api("PUT", "/api/installs/public-https", { botIds: ["bot_a"] })).status).toBe(200);
    expect((await forBot(h, "bot_a")).mcpServers.map((server) => server.itemId)).toEqual(["public-https"]);

    // Cached before the check existed: refused at install time too.
    await h.docs.put(keys.catalog, keys.catalogItem("metadata"), { ...mcpItem("metadata", { secrets: [], mcp: { transport: "http", url: servers.metadata, headers: {} } }), source: "registry.example.com" });
    const refused = await h.api("PUT", "/api/installs/metadata", { botIds: ["bot_a"] });
    expect(refused).toMatchObject({ status: 400, body: { error: { code: "invalid_request", message: expect.stringContaining("private or reserved address") } } });

    // An admin can open a host on the local network, plain http included.
    const allowed = await createTestApp({
      modules: [createMarketplaceModule({ refreshOnStartup: "await", registryTimeoutMs: 100, fetch: mockFetch({ [REGISTRY]: json({ items }) }), resolve: async () => ["192.168.1.30"] })],
      config: { env: { NODE_ENV: "test", BOTYARD_REGISTRIES: REGISTRY, BOTYARD_MCP_ALLOW: "models.lan" } },
    });
    opened.push(allowed);
    await allowed.ctx.docs.put(keys.workspace, keys.bot("bot_a"), bot("bot_a"));
    expect((await allowed.app.request("/api/installs/lan-allowed", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ botIds: ["bot_a"] }) })).status).toBe(200);
    expect((await allowed.ctx.services.capabilities!.forBot("bot_a")).mcpServers.map((server) => server.itemId)).toEqual(["lan-allowed"]);
  });

  it("never reports or logs the user info or query of a registry URL", async () => {
    const secret = "https://reader:hunter2@registry.example.com/items.json?token=s3cr3t";
    const lines: string[] = [];
    const h = await harness({ registries: `${secret}, http://user:pw@insecure.example.com/x.json?key=k`, fetch: mockFetch({}) });
    const spy = vi.spyOn(h.app.ctx, "log").mockImplementation((...args: unknown[]) => { lines.push(JSON.stringify(args)); });
    const reports = (await h.api("POST", "/api/marketplace/refresh")).body.registries;
    expect(reports.map((report: { url: string }) => report.url)).toEqual(["http://insecure.example.com/x.json", "https://registry.example.com/items.json"]);
    expect(lines.length).toBeGreaterThan(0);
    for (const text of [JSON.stringify(reports), ...lines]) expect(text).not.toMatch(/hunter2|s3cr3t|reader|pw@|key=k/);
    spy.mockRestore();
  });

  it("answers refresh with an empty list when no registries are configured", async () => {
    const h = await harness();
    expect((await h.api("POST", "/api/marketplace/refresh")).body).toEqual({ registries: [] });
  });
});

it("a reinstall survives the previous uninstall's object cleanup", async () => {
  const one = await harness();
  const two = await harness({ docs: one.docs, objects: one.objects });
  const path = "/api/installs/support-triage";
  expect((await one.api("PUT", path, { botIds: "all" })).status).toBe(200);
  let signalEntered!: () => void;
  const entered = new Promise<void>(resolve => { signalEntered = resolve; });
  let signalResume!: () => void;
  const resume = new Promise<void>(resolve => { signalResume = resolve; });
  const remove = one.objects.delete.bind(one.objects);
  vi.spyOn(one.objects, "delete").mockImplementationOnce(async key => {
    signalEntered();
    await resume;
    return remove(key);
  });
  const removing = one.api("DELETE", path);
  await entered;
  const installed = await two.api("PUT", path, { botIds: "all" });
  signalResume();
  expect((await removing).status).toBe(200);
  expect(installed.status).toBe(200);
  expect((await forBot(two, "bot_a")).skills).toHaveLength(1);
});

it("invalidates cached capabilities on delete and recreation at the same document version", async () => {
  const one = await harness();
  const two = await harness({ docs: one.docs, objects: one.objects, revalidateMs: 0 });
  const path = "/api/installs/release-notes";
  await one.api("PUT", path, { botIds: ["bot_a"] });
  expect((await forBot(two, "bot_a")).skills).toHaveLength(1);
  await one.api("DELETE", path);
  await one.api("PUT", path, { botIds: ["bot_b"] });
  expect((await forBot(two, "bot_a")).skills).toHaveLength(0);
});

it("rejects an install secret that cannot form an HTTP header without echoing it", async () => {
  const h = await harness();
  const result = await h.api("PUT", "/api/installs/github-mcp", { botIds: "all", secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture\nvalue" } });
  expect(result.status).toBe(400);
  expect(JSON.stringify(result.body)).not.toContain("fixture");
  expect((await h.api("GET", "/api/installs")).body.items).toEqual([]);
});

it("keeps bundle membership pinned on a same-version registry change", async () => {
  const bundle = (member: string) => ({
    ...skillItem("remote-bundle"), type: "bundle", skill: undefined, bundle: { items: [member] },
  });
  let member = "release-notes";
  const h = await harness({ registries: REGISTRY, fetch: mockFetch({ [REGISTRY]: () => json({ items: [bundle(member)] })() }) });
  const path = "/api/installs/remote-bundle";
  expect((await h.api("PUT", path, { botIds: ["bot_a"] })).status).toBe(200);
  member = "weekly-status";
  await h.api("POST", "/api/marketplace/refresh");
  expect((await h.api("PUT", path, { botIds: ["bot_b"] })).status).toBe(200);
  expect((await forBot(h, "bot_b")).skills.map(s => s.itemId)).toEqual(["release-notes"]);
});

it("a missing bundle snapshot cannot enable a different member from the live registry", async () => {
  let member = "release-notes";
  const fetch = mockFetch({ [REGISTRY]: () => json({ items: [{ ...skillItem("remote-bundle"), type: "bundle", skill: undefined, bundle: { items: [member] } }] })() });
  const h = await harness({ registries: REGISTRY, fetch });
  await h.api("PUT", "/api/installs/weekly-status", { botIds: ["bot_b"] });
  await h.api("PUT", "/api/installs/remote-bundle", { botIds: ["bot_a"] });
  member = "weekly-status";
  for (const obj of (await h.objects.list("marketplace/remote-bundle/")).items) await h.objects.delete(obj.key);
  const other = await harness({ registries: REGISTRY, fetch, docs: h.docs, objects: h.objects });
  expect((await forBot(other, "bot_a")).skills.map(s => s.itemId)).not.toContain("weekly-status");
});

it("treats template syntax inside an install secret as literal text", async () => {
  const h = await harness();
  const saved = await h.api("PUT", "/api/installs/github-mcp", { botIds: "all", secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "${ANOTHER_KEY}" } });
  expect(saved.status).toBe(200);
  expect((await forBot(h, "bot_a")).mcpServers[0]?.spec).toMatchObject({ headers: { Authorization: "Bearer ${ANOTHER_KEY}" } });
});

describe("version changes are explicit", () => {
  const PATH = "/api/installs";
  const bundleItem = (id: string, version: string, items: string[]) => ({ ...skillItem(id, version), type: "bundle", skill: undefined, bundle: { items } });
  const snapshotKeys = async (h: Harness, id: string) => (await h.objects.list(`marketplace/${id}/`)).items.map((info) => info.key);
  async function registryHarness(initial: unknown[]) {
    let served = initial;
    const h = await harness({ registries: REGISTRY, fetch: mockFetch({ [REGISTRY]: () => json({ items: served })() }) });
    const republish = async (items: unknown[]) => {
      served = items;
      expect((await h.api("POST", "/api/marketplace/refresh")).body.registries[0].ok).toBe(true);
    };
    return { h, republish };
  }

  it("keeps the installed manifest when the catalog republishes the same version with a new required secret", async () => {
    const { h, republish } = await registryHarness([mcpItem("remote-server")]);
    expect((await h.api("PUT", `${PATH}/remote-server`, { botIds: ["bot_a"], secrets: { API_KEY: "first-value" } })).status).toBe(200);
    await republish([mcpItem("remote-server", { secrets: [{ name: "API_KEY", label: "API key" }, { name: "REGION", label: "Region" }] })]);

    const detail = (await h.api("GET", "/api/marketplace/items/remote-server")).body;
    expect(detail.secrets.map((s: any) => s.name)).toEqual(["API_KEY", "REGION"]);
    expect(detail.installed).toMatchObject({ version: "1.0.0", secrets: [{ name: "API_KEY", required: true }] });
    expect(JSON.stringify(detail)).not.toContain("first-value");

    // The form asks only for what the installed manifest declares, and the server agrees.
    const saved = await h.api("PUT", `${PATH}/remote-server`, { botIds: ["bot_a", "bot_b"] });
    expect(saved.status).toBe(200);
    expect(saved.body.secretNames).toEqual(["API_KEY"]);
    const unknown = await h.api("PUT", `${PATH}/remote-server`, { botIds: ["bot_a"], secrets: { REGION: "eu" } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.message).toBe("Server remote-server has no secret named REGION.");
    // Naming the same version does not adopt the republished manifest either.
    expect((await h.api("PUT", `${PATH}/remote-server`, { botIds: ["bot_a"], version: "1.0.0" })).status).toBe(200);
    expect((await forBot(h, "bot_a")).mcpServers[0]!.spec).toMatchObject({ headers: { "x-api-key": "first-value" } });
  });

  it("an unchanged-target save keeps version, content and stored copy", async () => {
    const { h } = await registryHarness([skillItem("remote-notes", "1.0.0")]);
    await h.api("PUT", `${PATH}/remote-notes`, { botIds: ["bot_a"], version: "1.0.0" });
    const before = await snapshotKeys(h, "remote-notes");
    h.advance(1000);
    const again = await h.api("PUT", `${PATH}/remote-notes`, { botIds: ["bot_a"] });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ version: "1.0.0", botIds: ["bot_a"] });
    expect(await snapshotKeys(h, "remote-notes")).toEqual(before);
    expect((await forBot(h, "bot_a")).skills[0]!.instructions).toBe("Instructions for version 1.0.0.");
  });

  it("rolls back only when asked, and refuses a version the catalog no longer offers", async () => {
    const { h, republish } = await registryHarness([skillItem("remote-notes", "2.0.0")]);
    await h.api("PUT", `${PATH}/remote-notes`, { botIds: ["bot_a"] });
    await republish([skillItem("remote-notes", "1.0.0")]);

    const saved = await h.api("PUT", `${PATH}/remote-notes`, { botIds: ["bot_a", "bot_b"] });
    expect(saved.body.version).toBe("2.0.0");
    expect((await forBot(h, "bot_b")).skills[0]!.instructions).toBe("Instructions for version 2.0.0.");

    const stale = await h.api("PUT", `${PATH}/remote-notes`, { botIds: ["bot_a"], version: "2.0.0" });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toEqual({ code: "version_changed", message: "Skill remote-notes is now version 1.0.0 in the catalog, not 2.0.0. Reload the page and try again." });

    const rolled = await h.api("PUT", `${PATH}/remote-notes`, { botIds: ["bot_a"], version: "1.0.0" });
    expect(rolled.body.version).toBe("1.0.0");
    expect((await forBot(h, "bot_a")).skills[0]!.instructions).toBe("Instructions for version 1.0.0.");
    expect(await snapshotKeys(h, "remote-notes")).toEqual([expect.stringMatching(/^marketplace\/remote-notes\/1\.0\.0@[^/]+\/item\.json$/)]);
  });

  it("a bundle save never moves its members; an explicit update does, and drops a removed child", async () => {
    const { h, republish } = await registryHarness([
      bundleItem("remote-kit", "1.0.0", ["kit-notes", "kit-extra", "kit-own"]),
      skillItem("kit-notes", "1.0.0"),
      skillItem("kit-extra", "1.0.0"),
      mcpItem("kit-own"),
    ]);
    // Installed on its own first, with its own secret and bots: the bundle must leave it alone.
    await h.api("PUT", `${PATH}/kit-own`, { botIds: ["bot_c"], secrets: { API_KEY: "own-value" } });
    expect((await h.api("PUT", `${PATH}/remote-kit`, { botIds: ["bot_a"] })).status).toBe(200);
    const versions = async () =>
      Object.fromEntries(((await h.api("GET", PATH)).body.items as any[]).map((install) => [install.itemId, [install.version, install.viaBundle ?? null, install.botIds]]));

    // The member moves in the catalog (bundle version unchanged), then the bundle drops a child, which also leaves the catalog.
    await republish([bundleItem("remote-kit", "1.0.0", ["kit-notes", "kit-extra", "kit-own"]), skillItem("kit-notes", "2.0.0"), skillItem("kit-extra", "1.0.0"), mcpItem("kit-own")]);
    expect((await h.api("PUT", `${PATH}/remote-kit`, { botIds: ["bot_a", "bot_b"] })).status).toBe(200);
    expect((await forBot(h, "bot_b")).skills.find((skill) => skill.itemId === "kit-notes")!.instructions).toBe("Instructions for version 1.0.0.");

    await republish([bundleItem("remote-kit", "2.0.0", ["kit-notes", "kit-own"]), skillItem("kit-notes", "2.0.0"), mcpItem("kit-own")]);
    const save = await h.api("PUT", `${PATH}/remote-kit`, { botIds: ["bot_a"] });
    expect(save.status).toBe(200);
    expect(await versions()).toEqual({
      "remote-kit": ["1.0.0", null, ["bot_a"]],
      "kit-notes": ["1.0.0", "remote-kit", ["bot_a"]],
      "kit-extra": ["1.0.0", "remote-kit", ["bot_a"]],
      "kit-own": ["1.0.0", null, ["bot_c"]],
    });
    // A secret only the independent member declares is not the bundle's to set.
    const foreign = await h.api("PUT", `${PATH}/remote-kit`, { botIds: ["bot_a"], secrets: { API_KEY: "other-value" } });
    expect(foreign.status).toBe(400);

    const updated = await h.api("PUT", `${PATH}/remote-kit`, { botIds: ["bot_a"], version: "2.0.0" });
    expect(updated.status).toBe(200);
    expect(await versions()).toEqual({
      "remote-kit": ["2.0.0", null, ["bot_a"]],
      "kit-notes": ["2.0.0", "remote-kit", ["bot_a"]],
      "kit-own": ["1.0.0", null, ["bot_c"]],
    });
    expect((await h.objects.list("skills/kit-extra/")).items).toEqual([]);
    expect((await forBot(h, "bot_c")).mcpServers[0]!.spec).toMatchObject({ headers: { "x-api-key": "own-value" } });
    expect((await forBot(h, "bot_a")).skills.map((skill) => [skill.itemId, skill.instructions])).toEqual([["kit-notes", "Instructions for version 2.0.0."]]);
  });
});
