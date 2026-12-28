import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Bot, ConversationListItem } from "@botyard/core";
import { TEST_VIEWER_HEADER } from "../../../../server/src/lib/auth.ts";
import botsModule from "../../../../server/src/modules/bots/index.ts";
import { inboxIdle } from "../../../../server/src/modules/chat/inbox.ts";
import { startHarness, type Harness } from "../../../../server/src/modules/chat/test-helpers.ts";
import { setFetch } from "../../lib/api.ts";
import { resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { NewBotDialog } from "./NewBotDialog.tsx";

// The marketplace resolves its catalog from disk via import.meta.url, which the browser test environment rewrites.
vi.mock("../../../../server/src/modules/marketplace/index.ts", () => ({ default: { name: "marketplace", setup() {} } }));
vi.mock("../../../../server/src/modules/marketplace/catalog.ts", () => ({
  BUILTIN_SOURCE: "builtin",
  DEFAULT_CATALOG_DIR: "",
  loadBuiltinCatalog: () => new Map(),
  Catalog: class {},
}));

let harness: Harness | undefined;
afterEach(async () => {
  resetFetch();
  await harness?.close();
  harness = undefined;
});

it.each([
  { taken: false, suggested: "Scout" },
  { taken: true, suggested: "Scout 2" },
])("creates one Research bot named $suggested and opens its persisted direct chat", async ({ taken, suggested }) => {
  const server = await startHarness({}, { BOTYARD_SEED: "off" }, undefined, [botsModule]);
  harness = server;
  const member = await server.addUser(testMember.id);
  if (taken) await server.addBot("Scout", { createdBy: member.userId });
  const listBots = async () => (await server.call("GET", "bots", undefined, 200, member)).items as Bot[];
  const before = await listBots();

  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const headers = new Headers(init?.headers);
    headers.set(TEST_VIEWER_HEADER, JSON.stringify(member));
    return server.app.request(url.pathname + url.search, { ...init, headers });
  }) as typeof fetch);

  const { router } = renderWithProviders(<NewBotDialog open onClose={() => {}} bots={before} />, undefined, { viewer: testMember });
  const dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
  await userEvent.click(dialog.getByRole("button", { name: "Research" }));
  expect(dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe(suggested);
  await userEvent.click(dialog.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/chats\/[^/]+$/));

  const after = await listBots();
  expect(after).toHaveLength(before.length + 1);
  const added = after.filter((bot) => !before.some((existing) => existing.id === bot.id));
  expect(added).toMatchObject([{ name: suggested, role: "Research", createdBy: member.userId }]);
  await inboxIdle(server.ctx);
  const chats = (await server.call("GET", "conversations?kind=direct", undefined, 200, member)).items as ConversationListItem[];
  expect(chats).toMatchObject([{ kind: "direct", botIds: [added[0]!.id], ownerId: member.userId }]);
  expect(router.state.location.pathname).toBe(`/chats/${chats[0]!.id}`);
}, 15_000);
