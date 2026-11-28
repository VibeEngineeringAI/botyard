/**
 * The archived bot's Open chat against the real server modules (in-memory stores), signed in as a member.
 * Proves the rank-101 case end to end and that a restore during the lookup creates nothing.
 */
import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONVERSATION_PAGE_SIZE, type Bot, type ConversationListItem } from "@botyard/core";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { setFetch } from "../../lib/api.ts";
import { startHarness, type Harness } from "../../../../server/src/modules/chat/test-helpers.ts";
import { inboxIdle } from "../../../../server/src/modules/chat/inbox.ts";
import { TEST_VIEWER_HEADER } from "../../../../server/src/lib/auth.ts";
import botsModule from "../../../../server/src/modules/bots/index.ts";
import { BotEditor } from "./BotEditor.tsx";
import { resetFetch } from "./testApi.ts";

// The marketplace reads its catalog from disk by `import.meta.url`, which the browser-like test environment rewrites. Not used here.
vi.mock("../../../../server/src/modules/marketplace/index.ts", () => ({ default: { name: "marketplace", setup() {} } }));
vi.mock("../../../../server/src/modules/marketplace/catalog.ts", () => ({
  BUILTIN_SOURCE: "builtin",
  DEFAULT_CATALOG_DIR: "",
  loadBuiltinCatalog: () => new Map(),
  Catalog: class {},
}));

let h: Harness | undefined;
afterEach(async () => {
  resetFetch();
  await h?.close();
  h = undefined;
});

type Viewer = Awaited<ReturnType<Harness["addUser"]>>;

/** Routes the client's requests to the server as `viewer`; `hold` may delay a request before it reaches the server. */
function connect(harness: Harness, viewer: Viewer, hold?: (url: URL) => Promise<void> | undefined) {
  const sent: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const method = init?.method ?? "GET";
    sent.push(`${method} ${url.pathname}${url.search}`);
    await hold?.(url);
    const headers = new Headers(init?.headers);
    headers.set(TEST_VIEWER_HEADER, JSON.stringify(viewer));
    return harness.app.request(`${url.pathname}${url.search}`, { method, headers, body: init?.body ?? null });
  }) as typeof fetch);
  return sent;
}

/**
 * A member with an old direct chat with Juno, maybe a direct chat with the owner's Atlas (then rank 101),
 * and `CONVERSATION_PAGE_SIZE` newer group chats. Atlas is then archived.
 */
async function setup({ chatFirst }: { chatFirst: boolean }) {
  const harness = await startHarness({}, { BOTYARD_SEED: "off" }, undefined, [botsModule]);
  h = harness;
  const alice = await harness.addUser("alice");
  const member = await harness.addUser(testMember.id);
  const atlas = await harness.addBot("Atlas", { createdBy: "alice" });
  const juno = await harness.addBot("Juno", { createdBy: "alice" });
  const vega = await harness.addBot("Vega", { createdBy: "alice" });
  // The oldest chat, so the chat list always runs past its first page.
  await harness.call("POST", "conversations", { kind: "direct", botIds: [juno.id] }, 201, member);
  harness.clock.time += 1000;
  const chat = chatFirst ? (await harness.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, member)).id as string : undefined;
  for (let i = 0; i < CONVERSATION_PAGE_SIZE; i++) {
    harness.clock.time += 1000;
    await harness.call("POST", "conversations", { kind: "group", botIds: [juno.id, vega.id], title: `Group ${i}` }, 201, member);
  }
  await harness.call("POST", `bots/${atlas.id}/archive`, undefined, 200, alice);
  await inboxIdle(harness.ctx);
  const archived = (await harness.call("GET", `bots/${atlas.id}`, undefined, 200, member)) as Bot;
  expect(archived.archived).toBeDefined();
  return { harness, alice, member, atlas: archived, chat };
}

const directsWith = async (harness: Harness, viewer: Viewer, botId: string) =>
  ((await harness.call("GET", "conversations?kind=direct&limit=200", undefined, 200, viewer)).items as ConversationListItem[]).filter((c) => c.botIds[0] === botId);

describe("An archived bot's Open chat, against the server", () => {
  it("links to the member's chat at rank 101 with only reads", async () => {
    const { harness, member, atlas, chat } = await setup({ chatFirst: true });
    // Rank 101: page one of the chat list is the 100 newer groups.
    const pageOne = await harness.call("GET", "conversations", undefined, 200, member);
    expect(pageOne.items).toHaveLength(CONVERSATION_PAGE_SIZE);
    expect(pageOne.items.some((c: ConversationListItem) => c.id === chat)).toBe(false);
    expect(pageOne.cursor).toBeTruthy();

    const sent = connect(harness, member);
    renderWithProviders(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />, undefined, { viewer: testMember });
    expect((await screen.findByRole("link", { name: "Open chat" }, { timeout: 5000 })).getAttribute("href")).toBe(`/chats/${chat}`);
    expect(sent.filter((r) => !r.startsWith("GET "))).toEqual([]);
    expect(sent.filter((r) => r.startsWith("GET /api/conversations"))).toEqual(["GET /api/conversations", "GET /api/conversations?kind=direct&limit=200"]);
  }, 20_000);

  it("creates no chat when the owner restores the bot while a member without one is looking", async () => {
    const { harness, alice, member, atlas } = await setup({ chatFirst: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    const sent = connect(harness, member, (url) => {
      if (url.searchParams.get("kind") !== "direct") return undefined;
      held = true;
      return gate;
    });
    // The member's page still shows Atlas as archived throughout: its copy of the bot is not refreshed.
    renderWithProviders(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />, undefined, { viewer: testMember });
    await waitFor(() => expect(held).toBe(true), { timeout: 5000 });
    expect(screen.getByRole("button", { name: "Open chat" }).getAttribute("aria-busy")).toBe("true");

    await harness.call("POST", `bots/${atlas.id}/restore`, undefined, 200, alice);
    release();
    expect(await screen.findByText("You have no chat with Atlas.", undefined, { timeout: 5000 })).toBeTruthy();
    await inboxIdle(harness.ctx);
    expect(sent.filter((r) => !r.startsWith("GET "))).toEqual([]);
    expect(await directsWith(harness, member, atlas.id)).toEqual([]);

    // The window is real: the create route sent at this moment would have started a chat.
    await harness.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, member);
  }, 20_000);
});
