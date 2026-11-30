/** Chats with an archived bot: readable, but it can't be messaged or @mentioned. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Conversation } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core/rules";
import { fixtureBots, fixtureComputers, fixtureConversations, fixtureMessages } from "../../dev/fixtures.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(resetFetch);

const at = Date.now() - 3 * 86_400_000;
const archive = (b: Bot): Bot => ({ ...b, archived: { at, by: testAdmin.id, byName: testAdmin.name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS } });
const conv = (id: string): Conversation => fixtureConversations.find((c) => c.id === id)!;

/** By default Atlas (in both chats) is archived. Bots in `deletedIds` are gone from the list. */
function serve(archivedIds: string[] = ["b_atlas"], deletedIds: string[] = [], expiredIds: string[] = []) {
  const expire = (b: Bot): Bot => ({ ...b, archived: { at: at - BOT_ARCHIVE_RETENTION_MS, by: testAdmin.id, byName: testAdmin.name, purgeAt: at } });
  const bots = fixtureBots
    .filter((b) => !deletedIds.includes(b.id))
    .map((b) => (expiredIds.includes(b.id) ? expire(b) : archivedIds.includes(b.id) ? archive(b) : b));
  return mockApi({
    "GET /api/bots": () => ({ items: bots }),
    "GET /api/conversations/c_digest": () => conv("c_digest"),
    "GET /api/conversations/c_digest/messages": () => ({ items: fixtureMessages["c_digest"] ?? [] }),
    "GET /api/conversations/c_digest/checkpoints": () => ({ items: [] }),
    "GET /api/conversations/c_digest/turn": () => ({ running: false }),
    "GET /api/computers": () => ({ items: fixtureComputers() }),
    "GET /api/routines": () => ({ items: [] }),
    "GET /api/users": () => ({ items: [testAdmin] }),
    "GET /api/conversations/c_atlas": () => conv("c_atlas"),
    "GET /api/conversations/g_launch": () => ({ ...conv("g_launch"), ownerId: testAdmin.id }),
    "GET /api/conversations/c_atlas/messages": () => ({ items: fixtureMessages["c_atlas"] ?? [] }),
    "GET /api/conversations/g_launch/messages": () => ({ items: fixtureMessages["g_launch"] ?? [] }),
    "GET /api/conversations/c_atlas/checkpoints": () => ({ items: [] }),
    "GET /api/conversations/g_launch/checkpoints": () => ({ items: [] }),
    "GET /api/conversations/g_launch/people": () => ({ items: [{ id: testAdmin.id, name: testAdmin.name }] }),
    "GET /api/conversations/c_atlas/turn": () => ({ running: false }),
    "GET /api/conversations/g_launch/turn": () => ({ running: false }),
  });
}

function renderThread(conversationId: string) {
  const rootRoute = createRootRoute();
  const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${conversationId}`] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("a chat with an archived bot", () => {
  it("marks it archived in the header and replaces the composer with the restore bar", async () => {
    serve();
    renderThread("c_atlas");
    await screen.findAllByRole("article", { name: "Atlas said" });
    expect(within(screen.getByRole("banner")).getByText("Archived")).toBeTruthy();
    const bar = screen.getByRole("region", { name: "Atlas is archived" });
    expect(within(bar).getByRole("button", { name: "Restore Atlas" })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("separator", { name: /^You archived Atlas · / })).toBeTruthy();
  });

  it("offers no Approve or Deny on its pending request, and says why", async () => {
    serve();
    renderThread("c_atlas");
    const card = await screen.findByRole("region", { name: "Approval request" });
    expect(within(card).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "Deny" })).toBeNull();
    expect(within(card).getByText("Restore Atlas to answer this.")).toBeTruthy();
  });

  it("offers Approve and Deny while the bot is active", async () => {
    serve([]);
    renderThread("c_atlas");
    const card = await screen.findByRole("region", { name: "Approval request" });
    expect(within(card).getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("can't answer its question's choices", async () => {
    serve(["b_digest"]);
    renderThread("c_digest");
    const group = await screen.findByRole("group", { name: "What should I send you?" });
    const options = within(group).getAllByRole("button") as HTMLButtonElement[];
    expect(options.length).toBeGreaterThan(0);
    expect(options.every((b) => b.disabled)).toBe(true);
  });

  it("won't start its computer from the details panel", async () => {
    serve(["b_digest"]);
    renderThread("c_digest");
    await screen.findByRole("group", { name: "What should I send you?" });
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    const panel = await screen.findByRole("region", { name: "Computer" });
    expect((within(panel).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(panel).getByText("Hacker News Bot is archived. Restore it to start its computer.")).toBeTruthy();
  });

  it("replaces a group's composer when every bot in it is archived", async () => {
    serve(["b_atlas", "b_juno", "b_wren"]);
    renderThread("g_launch");
    const bar = await screen.findByRole("region", { name: "Every bot here is archived" });
    expect(within(bar).getByRole("button", { name: "Restore Atlas" })).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps the group composer but doesn't offer the archived bot to @mention", async () => {
    serve();
    renderThread("g_launch");
    const box = await screen.findByRole("combobox");
    fireEvent.change(box, { target: { value: "@" } });
    (box as HTMLTextAreaElement).setSelectionRange(1, 1);
    fireEvent.select(box);
    const list = await screen.findByRole("listbox", { name: "Mention a bot" });
    const names = within(list).getAllByRole("option").map((o) => o.textContent ?? "");
    expect(names.some((n) => n.startsWith("Juno"))).toBe(true);
    expect(names.some((n) => n.startsWith("Atlas"))).toBe(false);
    expect(within(screen.getByRole("banner")).getByText(/Atlas \(archived\)/)).toBeTruthy();
  });
});

describe("a group chat one of whose bots was deleted", () => {
  it("is read-only, though its other bots are active", async () => {
    serve([], ["b_atlas"]);
    renderThread("g_launch");
    const bar = await screen.findByRole("region", { name: "This chat is read-only" });
    expect(within(bar).getByText("A bot in this chat was deleted, so the chat is read-only now.")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    // Its history is still there.
    expect((await screen.findAllByRole("article", { name: "Juno said" })).length).toBeGreaterThan(0);
  });

  it("is read-only while a delete is still finishing (its archive time is up)", async () => {
    serve([], [], ["b_atlas"]);
    renderThread("g_launch");
    expect(await screen.findByRole("region", { name: "This chat is read-only" })).toBeTruthy();
  });

  it("stays open while its bots are only archived", async () => {
    serve();
    renderThread("g_launch");
    expect(await screen.findByRole("combobox")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "This chat is read-only" })).toBeNull();
  });
});
