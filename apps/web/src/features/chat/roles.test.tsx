/**
 * What admins and members see in chat. Members get bots and messages without
 * model fields (the server strips them); nothing model-related may appear.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Checkpoint, Conversation, ConversationPatch, Message, PublicUser } from "@botyard/core";
import { forMemberBot, forMemberCheckpoint, forMemberComputer, forMemberMessage } from "@botyard/core/rules";
import { fixtureBots, fixtureComputers, fixtureConversations, fixtureMessages } from "../../dev/fixtures.ts";
import { applyEventToCache, resetWorkingBots } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { NewGroupDialog } from "./NewGroupDialog.tsx";
import { ThreadPage } from "./ThreadPage.tsx";

afterEach(() => {
  resetFetch();
  resetWorkingBots();
});

/** Everything a member must never see. */
const MODEL_WORDS = [
  ...new Set(fixtureBots.map((b) => b.routing!.primary.model)),
  "anthropic",
  "openai",
  "gemini",
  "p_or",
  "provider",
  "tokens",
  "fell back",
  "demo",
  "gpt",
];

const checkpoints: Checkpoint[] = [
  {
    id: "cp2",
    conversationId: "c_atlas",
    coversThrough: "m2",
    messagesCovered: 2,
    previousId: "cp1",
    summary: "Atlas verified the retry fix: three green runs.",
    tokensBefore: 18_420,
    tokensAfter: 2_310,
    model: { provider: "p_or", model: "openai/gpt-6-mini" },
    reason: "threshold",
    createdAt: Date.UTC(2026, 10, 25, 10, 45),
  },
  {
    id: "cp1",
    conversationId: "c_atlas",
    coversThrough: "m1",
    messagesCovered: 1,
    summary: "Asked to verify the fix.",
    tokensBefore: 9_100,
    tokensAfter: 1_020,
    model: { provider: "p_or", model: "openai/gpt-6-mini" },
    reason: "manual",
    createdAt: Date.UTC(2026, 10, 25, 10, 43),
  },
];
/** What a member gets: `MemberCheckpoint`, without the model or token counts. */
const memberCheckpoints = checkpoints.map(forMemberCheckpoint);

function serve(viewer: PublicUser, over: Record<string, (b: unknown, url: URL) => unknown> = {}) {
  const member = viewer.role === "member";
  const bots: Bot[] = member ? fixtureBots.map((b) => forMemberBot(b) as Bot) : fixtureBots;
  const messages = (id: string): Message[] => (fixtureMessages[id] ?? []).map((m) => (member ? forMemberMessage(m) : m));
  const conv = (id: string): Conversation | undefined => fixtureConversations.find((c) => c.id === id);
  return mockApi({
    "GET /api/bots": () => ({ items: bots }),
    "GET /api/computers": () => ({ items: member ? fixtureComputers().map(forMemberComputer) : fixtureComputers() }),
    "GET /api/routines": () => ({ items: [] }),
    "GET /api/users": () => (member ? apiError(403, "forbidden", "Only an admin can do this.") : { items: [testAdmin, testMember] }),
    "GET /api/conversations/c_atlas": () => conv("c_atlas"),
    "GET /api/conversations/g_launch": () => ({ ...conv("g_launch")!, ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam"] }),
    "GET /api/conversations/c_atlas/messages": () => ({ items: messages("c_atlas") }),
    // g1 was written by Mo (the member).
    "GET /api/conversations/g_launch/messages": () => ({ items: messages("g_launch").map((m) => (m.id === "g1" ? { ...m, userId: testMember.id } : m)) }),
    "GET /api/conversations/c_atlas/checkpoints": () => ({ items: member ? memberCheckpoints : checkpoints }),
    "GET /api/conversations/g_launch/checkpoints": () => ({ items: [] }),
    "GET /api/conversations/g_launch/people": () => ({ items: [{ id: testAdmin.id, name: testAdmin.name }, { id: testMember.id, name: testMember.name }, { id: "u_sam", name: "Sam Reyes" }] }),
    "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
    ...over,
  });
}

/** `staleTime`: the app's own client uses 15s, so a thread reuses what its page prefetched. */
function renderThread(conversationId: string, viewer: PublicUser, { staleTime = 0 }: { staleTime?: number } = {}) {
  const rootRoute = createRootRoute();
  const thread = createRoute({ getParentRoute: () => rootRoute, path: "/chats/$conversationId", component: ThreadPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([thread]), history: createMemoryHistory({ initialEntries: [`/chats/${conversationId}`] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={viewer}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return Object.assign(view, { client });
}

const pageText = () => document.body.textContent ?? "";
const pageTitles = () => [...document.querySelectorAll("[title]")].map((e) => e.getAttribute("title")).join(" ");

describe("a direct chat", () => {
  it("shows a member no model, provider, token or fallback text anywhere", async () => {
    serve(testMember);
    renderThread("c_atlas", testMember);
    await screen.findAllByRole("article", { name: "Atlas said" });
    await screen.findByRole("note", { name: "Summary checkpoint" });
    // The bot's role stands in for the model in the header.
    expect(within(screen.getByRole("banner")).getByText("Research")).toBeTruthy();
    for (const word of MODEL_WORDS) {
      expect(pageText().toLowerCase()).not.toContain(word.toLowerCase());
      expect(pageTitles().toLowerCase()).not.toContain(word.toLowerCase());
    }
  });

  it("shows an admin the model, provider and tokens", async () => {
    serve(testAdmin);
    renderThread("c_atlas", testAdmin);
    const answer = (await screen.findAllByRole("article", { name: "Atlas said" }))[0]!;
    expect(within(answer).getByText(/anthropic\/claude-sonnet-5\.5 · 2,252 tokens/)).toBeTruthy();
    expect(within(answer).getByTitle(/provider p_or/)).toBeTruthy();
    expect(within(screen.getByRole("banner")).getByText("anthropic/claude-sonnet-5.5")).toBeTruthy();
  });

  it("shows a single handoff status and keeps delivery timing on the pending message", async () => {
    serve(testAdmin, {
      "GET /api/conversations/c_juno": () => fixtureConversations.find((c) => c.id === "c_juno"),
      "GET /api/conversations/c_juno/turn": () => ({ active: true, botId: "b_juno" }),
      "GET /api/conversations/c_juno/checkpoints": () => ({ items: [] }),
      "GET /api/conversations/c_juno/messages": () => ({
        items: fixtureMessages.c_juno,
        waiting: [{
          id: "waiting", conversationId: "c_juno", author: { type: "user" }, role: "user", createdAt: 1, meta: {},
          parts: [{ type: "text", text: "Use staging." }, { type: "data-botyard-waiting", data: { mode: "queue" } }],
        }],
      }),
    });
    renderThread("c_juno", testAdmin);
    await screen.findByText("Guide Juno’s current answer.");
    expect(screen.getAllByText("Asking Atlas…")).toHaveLength(1);
    expect(screen.queryByText("Juno is working…")).toBeNull();
    const form = screen.getByLabelText("Message Juno").closest("form")!;
    expect(within(form).getByRole("button", { name: "Stop" })).toBeTruthy();
    const pending = screen.getByText("Use staging.").closest("[data-pending]")!;
    expect(within(pending as HTMLElement).getByRole("status").textContent).toBe("Juno reads this after its current answer.");
    expect(screen.getAllByText(/after its current answer/)).toHaveLength(1);
  });

  it("marks the newest checkpoint after the last message it covers, and opens the summary and its chain", async () => {
    serve(testAdmin);
    renderThread("c_atlas", testAdmin);
    const marker = await screen.findByRole("note", { name: "Summary checkpoint" });
    expect(marker.textContent).toContain("Earlier messages are summarised for the bot. Nothing was removed.");
    // Every message stays in the transcript; the marker sits after m2 (the second message), which shows as two
    // messages because Atlas worked between speaking.
    const articles = screen.getAllByRole("article");
    expect(articles).toHaveLength(3);
    expect(articles[1]!.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(marker.compareDocumentPosition(articles[2]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await userEvent.click(within(marker).getByRole("button", { name: "View summary" }));
    const drawer = await screen.findByRole("dialog", { name: "What the bot remembers" });
    expect(within(drawer).getByText("Atlas verified the retry fix: three green runs.")).toBeTruthy();
    const chain = within(drawer).getByRole("list", { name: /Summary checkpoints/ });
    const rows = within(chain).getAllByRole("listitem").map((li) => li.textContent);
    expect(rows[0]).toMatch(/In use.*Covers 2 messages · The chat grew long.*18,420 → 2,310 tokens.*p_or · openai\/gpt-6-mini/);
    expect(rows[1]).toMatch(/Earlier.*Covers 1 message · Asked for in this chat.*9,100 → 1,020 tokens/);
  });

  it("shows a member the summary and chain without model details, even if the server sends them", async () => {
    serve(testMember, { "GET /api/conversations/c_atlas/checkpoints": () => ({ items: checkpoints }) });
    renderThread("c_atlas", testMember);
    const marker = await screen.findByRole("note", { name: "Summary checkpoint" });
    await userEvent.click(within(marker).getByRole("button", { name: "View summary" }));
    const drawer = await screen.findByRole("dialog", { name: "What the bot remembers" });
    expect(within(drawer).getByText(/18,420 → 2,310/)).toBeTruthy();
    expect(drawer.textContent).not.toMatch(/gpt|p_or/);
  });

  it("shows a member's checkpoints (no model, no token counts) without gaps", async () => {
    serve(testMember);
    renderThread("c_atlas", testMember);
    const marker = await screen.findByRole("note", { name: "Summary checkpoint" });
    await userEvent.click(within(marker).getByRole("button", { name: "View summary" }));
    const drawer = await screen.findByRole("dialog", { name: "What the bot remembers" });
    const rows = within(within(drawer).getByRole("list", { name: /Summary checkpoints/ })).getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(rows[0]).toMatch(/In use.*Covers 2 messages · The chat grew long/);
    expect(rows[1]).toMatch(/Earlier.*Covers 1 message · Asked for in this chat/);
    for (const row of rows) expect(row).not.toMatch(/tokens|undefined|NaN|→/);
  });

  it("tells a member the bot's computer is shared, and shows its lease as in use", async () => {
    serve(testMember);
    renderThread("c_atlas", testMember);
    await screen.findAllByRole("article", { name: "Atlas said" });
    await userEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "Show details" }));
    const panels = await screen.findAllByRole("region", { name: "Computer" });
    const text = panels.map((p) => p.textContent).join(" ");
    expect(text).toMatch(/shared by everyone who uses that bot/);
    expect(text).not.toMatch(/chat:|in-use/);
  });

  it("pins and unpins a message from its menu", async () => {
    const api = serve(testMember, {
      "PUT /api/conversations/c_atlas/messages/:id/pin": (body) => ({ ...forMemberMessage(fixtureMessages.c_atlas![1]!), pinned: (body as { pinned: boolean }).pinned }),
    });
    renderThread("c_atlas", testMember);
    // The fixture's first message is pinned already.
    expect(await screen.findByTitle("Always kept in the bot's memory")).toBeTruthy();
    await userEvent.click(screen.getAllByRole("button", { name: "Actions for Atlas's message" })[0]!);
    await userEvent.click(screen.getByRole("menuitem", { name: "Always keep in the bot's memory" }));
    await screen.findByText(/Pinned\. The bot always keeps this message/);
    await waitFor(() => expect(screen.getAllByTitle("Always kept in the bot's memory")).toHaveLength(2));
    await userEvent.click(screen.getByRole("button", { name: "Actions for your message" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Stop always keeping in the bot's memory" }));
    expect(api.writes()).toEqual([
      { method: "PUT", path: "/api/conversations/c_atlas/messages/m2/pin", body: { pinned: true } },
      { method: "PUT", path: "/api/conversations/c_atlas/messages/m1/pin", body: { pinned: false } },
    ]);
  });

  it("summarises on request, and says when there is nothing to summarise yet", async () => {
    let calls = 0;
    serve(testMember, {
      "POST /api/conversations/c_atlas/compact": () =>
        calls++ === 0 ? apiError(409, "nothing_to_compact", "There is nothing to compact.") : { ...memberCheckpoints[0], id: "cp3", messagesCovered: 3 },
    });
    renderThread("c_atlas", testMember);
    await screen.findAllByRole("article", { name: "Atlas said" });
    await userEvent.click(screen.getByRole("button", { name: "Chat options" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Summarise older messages now" }));
    expect(await screen.findByText(/Nothing to summarise yet/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Chat options" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Summarise older messages now" }));
    expect(await screen.findByText("Summarised 3 earlier messages for the bot. Nothing was removed.")).toBeTruthy();
  });

  it("works with a server that has no compaction yet", async () => {
    serve(testMember, { "GET /api/conversations/c_atlas/checkpoints": () => apiError(404, "not_found", "Not here.") });
    renderThread("c_atlas", testMember);
    await screen.findAllByRole("article", { name: "Atlas said" });
    expect(screen.queryByRole("note", { name: "Summary checkpoint" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  /** Serves the chain, answering `?limit=n` with the newest n, and records which reads were made. */
  function serveChain(items: Checkpoint[], over: Parameters<typeof serve>[1] = {}) {
    const reads: string[] = [];
    const api = serve(testAdmin, {
      "GET /api/conversations/c_atlas/checkpoints": (_b, url) => {
        const limit = url.searchParams.get("limit");
        reads.push(limit ? "limit=" + limit : "all");
        return { items: limit ? items.slice(0, Number(limit)) : items };
      },
      ...over,
    });
    return { api, reads };
  }

  it("reads only the newest checkpoint to open the thread, and the chain when its viewer opens", async () => {
    const { reads } = serveChain(checkpoints);
    renderThread("c_atlas", testAdmin, { staleTime: 15_000 });
    const marker = await screen.findByRole("note", { name: "Summary checkpoint" });
    const articles = screen.getAllByRole("article");
    expect(articles.at(-1)!.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(reads).toEqual(["limit=1"]);

    await userEvent.click(within(marker).getByRole("button", { name: "View summary" }));
    const drawer = await screen.findByRole("dialog", { name: "What the bot remembers" });
    // The newest summary shows at once; the earlier one arrives with the chain.
    expect(within(drawer).getByText("Atlas verified the retry fix: three green runs.")).toBeTruthy();
    const chain = within(drawer).getByRole("list", { name: /Summary checkpoints/ });
    await waitFor(() => expect(within(chain).getAllByRole("listitem")).toHaveLength(2));
    expect(within(drawer).queryByRole("status")).toBeNull();
    expect(reads).toEqual(["limit=1", "all"]);
  });

  it("does not read a chain when the newest checkpoint is the first", async () => {
    const { reads } = serveChain([{ ...checkpoints[0]!, previousId: undefined }]);
    renderThread("c_atlas", testAdmin, { staleTime: 15_000 });
    await userEvent.click(within(await screen.findByRole("note", { name: "Summary checkpoint" })).getByRole("button", { name: "View summary" }));
    const drawer = await screen.findByRole("dialog", { name: "What the bot remembers" });
    expect(within(within(drawer).getByRole("list", { name: /Summary checkpoints/ })).getAllByRole("listitem")).toHaveLength(1);
    expect(within(drawer).queryByRole("alert")).toBeNull();
    expect(within(drawer).queryByRole("status")).toBeNull();
    expect(reads).toEqual(["limit=1"]);
  });

  it("says when earlier summaries could not be loaded, rather than showing none, and retries", async () => {
    let failing = true;
    const reads: string[] = [];
    serve(testAdmin, {
      "GET /api/conversations/c_atlas/checkpoints": (_b, url) => {
        const limit = url.searchParams.get("limit");
        reads.push(limit ? "limit=" + limit : "all");
        if (limit) return { items: checkpoints.slice(0, 1) };
        return failing ? apiError(503, "unavailable", "The server is busy. Try again in a moment.") : { items: checkpoints };
      },
    });
    renderThread("c_atlas", testAdmin);
    await userEvent.click(within(await screen.findByRole("note", { name: "Summary checkpoint" })).getByRole("button", { name: "View summary" }));
    const drawer = await screen.findByRole("dialog", { name: "What the bot remembers" });
    const alert = await within(drawer).findByRole("alert");
    expect(alert.textContent).toContain("Earlier summaries couldn't be loaded.");
    // The summary in use stays readable.
    expect(within(drawer).getByText("Atlas verified the retry fix: three green runs.")).toBeTruthy();
    failing = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    const chain = within(drawer).getByRole("list", { name: /Summary checkpoints/ });
    await waitFor(() => expect(within(chain).getAllByRole("listitem")).toHaveLength(2));
    expect(within(drawer).queryByRole("alert")).toBeNull();
  });

  it.each([
    ["is gone", () => apiError(404, "not_found", "Conversation not found.")],
    ["lacks the summary in use", () => ({ items: checkpoints.slice(1) })],
  ])("treats a chain that %s as unavailable, not empty", async (_case, all) => {
    serve(testAdmin, {
      "GET /api/conversations/c_atlas/checkpoints": (_b, url) => (url.searchParams.get("limit") ? { items: checkpoints.slice(0, 1) } : all()),
    });
    renderThread("c_atlas", testAdmin);
    await userEvent.click(within(await screen.findByRole("note", { name: "Summary checkpoint" })).getByRole("button", { name: "View summary" }));
    const drawer = await screen.findByRole("dialog", { name: "What the bot remembers" });
    expect((await within(drawer).findByRole("alert")).textContent).toContain("Earlier summaries couldn't be loaded.");
    expect(within(within(drawer).getByRole("list", { name: /Summary checkpoints/ })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("marks a summarised chat whose newest checkpoint could not be read, and retries", async () => {
    let failing = true;
    const conversation = { ...fixtureConversations.find((c) => c.id === "c_atlas")!, latestCheckpointId: "cp2" };
    serve(testAdmin, {
      "GET /api/conversations/c_atlas": () => conversation,
      "GET /api/conversations/c_atlas/checkpoints": () => (failing ? apiError(503, "unavailable", "The server is busy.") : { items: checkpoints.slice(0, 1) }),
    });
    renderThread("c_atlas", testAdmin);
    const marker = await screen.findByRole("note", { name: "Summary checkpoint" });
    expect(marker.textContent).toContain("the summary couldn't be loaded");
    expect(screen.getAllByRole("article")[0]!.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    failing = false;
    await userEvent.click(within(marker).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("note", { name: "Summary checkpoint" }).textContent).toContain("Nothing was removed."));
    expect(screen.getByRole("note", { name: "Summary checkpoint" }).textContent).not.toContain("couldn't");
    expect(within(screen.getByRole("note", { name: "Summary checkpoint" })).getByRole("button", { name: "View summary" })).toBeTruthy();
  });

  it("shows no marker when the read fails for a chat that was never summarised", async () => {
    serve(testAdmin, { "GET /api/conversations/c_atlas/checkpoints": () => apiError(503, "unavailable", "The server is busy.") });
    renderThread("c_atlas", testAdmin);
    await screen.findAllByRole("article");
    await waitFor(() => expect(screen.queryByRole("note", { name: "Summary checkpoint" })).toBeNull());
  });

  it("moves the marker as soon as a new checkpoint is made, by request or by event", async () => {
    let items: Checkpoint[] = [];
    serve(testAdmin, {
      "GET /api/conversations/c_atlas/checkpoints": (_b, url) => ({ items: url.searchParams.get("limit") ? items.slice(0, 1) : items }),
      "POST /api/conversations/c_atlas/compact": () => {
        items = [{ ...checkpoints[1]!, previousId: undefined }];
        return items[0];
      },
    });
    const { client } = renderThread("c_atlas", testAdmin);
    await screen.findAllByRole("article");
    expect(screen.queryByRole("note", { name: "Summary checkpoint" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Chat options" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Summarise older messages now" }));
    // Right after your first message (m1), so before Atlas's first answer.
    const first = await screen.findByRole("note", { name: "Summary checkpoint" });
    expect(first.compareDocumentPosition(screen.getAllByRole("article")[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    items = checkpoints;
    applyEventToCache(client, { type: "checkpoint.created", conversationId: "c_atlas", checkpointId: "cp2" });
    await waitFor(() => {
      const marker = screen.getByRole("note", { name: "Summary checkpoint" });
      // After m2, between Atlas's two answers.
      const articles = screen.getAllByRole("article");
      expect(articles.at(-2)!.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(marker.compareDocumentPosition(articles.at(-1)!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });
});

describe("a group chat", () => {
  it("shows a member who else is in it and bot roles, with no models", async () => {
    serve(testMember);
    renderThread("g_launch", testMember);
    const header = await screen.findByRole("banner");
    await waitFor(() => expect(header.textContent).toContain("You and 2 others, Atlas, Juno, Wren"));
    // Messages by other people carry their name, not "Someone else".
    expect(pageText()).not.toContain("Someone else");
    for (const word of MODEL_WORDS) expect(pageText().toLowerCase()).not.toContain(word.toLowerCase());
    await userEvent.click(within(header).getByRole("button", { name: "Members" }));
    const drawer = await screen.findByRole("dialog", { name: "Members" });
    const people = within(drawer).getByRole("list", { name: "People" });
    expect(people.textContent).toContain("You");
    // Names come from the participants' own route, so a member sees them too.
    await waitFor(() => expect(people.textContent).toContain("Sam Reyes"));
    expect(people.textContent).toContain("Ada Admin");
    expect(people.textContent).not.toMatch(/other (person|people) in this chat/);
    const bots = within(drawer).getByRole("list", { name: "Bots" });
    expect(bots.textContent).toContain("Research");
    expect(bots.textContent).not.toMatch(/anthropic|openai|gemini|openrouter/);
  });

  it("shows whose message is whose", async () => {
    serve(testAdmin);
    renderThread("g_launch", testAdmin);
    expect(await screen.findByRole("article", { name: "Mo Member said" })).toBeTruthy();
  });

  it("shows a member their own message as theirs", async () => {
    serve(testMember);
    renderThread("g_launch", testMember);
    await screen.findAllByRole("article", { name: "Atlas said" });
    expect(screen.queryByRole("article", { name: /Mo Member said|Someone else said/ })).toBeNull();
  });

  it("shows an admin people by name and bot models", async () => {
    serve(testAdmin);
    renderThread("g_launch", testAdmin);
    const header = await screen.findByRole("banner");
    await userEvent.click(within(header).getByRole("button", { name: "Members" }));
    const drawer = await screen.findByRole("dialog", { name: "Members" });
    const people = within(drawer).getByRole("list", { name: "People" });
    await waitFor(() => expect(people.textContent).toContain("Mo Member"));
    expect(people.textContent).toContain("Started this chat");
    // u_sam isn't in the admin directory; the people route names them.
    await waitFor(() => expect(people.textContent).toContain("Sam Reyes"));
    expect(within(drawer).getByRole("list", { name: "Bots" }).textContent).toContain("anthropic/claude-sonnet-5.5");
  });
});

describe("new group dialog", () => {
  function renderDialog(viewer: PublicUser) {
    const rootRoute = createRootRoute({ component: () => <NewGroupDialog open onClose={() => {}} /> });
    const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ["/"] }) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <ViewerProvider user={viewer}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  it("shows a member bot roles only, and adds people by email", async () => {
    const api = serve(testMember, { "POST /api/conversations": (b) => ({ ...fixtureConversations[4]!, ...(b as object), id: "g_new", memberIds: [] }) });
    renderDialog(testMember);
    await screen.findByText("Atlas");
    for (const word of MODEL_WORDS) expect(pageText().toLowerCase()).not.toContain(word.toLowerCase());
    await userEvent.click(screen.getByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Juno/ }));
    await userEvent.type(screen.getByLabelText("Add people by email"), "Sam@Example.com, kit@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toEqual({ kind: "group", botIds: ["b_atlas", "b_juno"], maxBotTurns: 3, memberEmails: ["sam@example.com", "kit@example.com"] });
    // A server that added fewer people than asked: say so rather than pretend.
    expect(await screen.findByText(/not everyone you listed was added/)).toBeTruthy();
    expect(api.calls.some((c) => c.path === "/api/users")).toBe(false);
  });

  it("lets an admin pick people from the directory", async () => {
    const api = serve(testAdmin, { "POST /api/conversations": (b) => ({ ...fixtureConversations[4]!, ...(b as object), id: "g_new" }) });
    renderDialog(testAdmin);
    expect(await screen.findAllByText("anthropic/claude-sonnet-5.5")).toBeTruthy();
    await userEvent.click(screen.getByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Juno/ }));
    await userEvent.click(await screen.findByRole("checkbox", { name: /Mo Member/ }));
    await userEvent.click(screen.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({ memberIds: ["u_member"] });
    expect(screen.queryByText(/not everyone you listed/)).toBeNull();
  });

  it("names each address the server could not find", async () => {
    serve(testMember, { "POST /api/conversations": () => apiError(400, "unknown_member", "No account uses kit@example.com.") });
    renderDialog(testMember);
    await userEvent.click(await screen.findByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Juno/ }));
    await userEvent.type(screen.getByLabelText("Add people by email"), "sam@example.com, kit@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Create group" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("No account uses kit@example.com.");
    const listed = within(within(alert).getByRole("list", { name: "Addresses not found" })).getAllByRole("listitem");
    expect(listed.map((li) => li.textContent)).toEqual(["kit@example.com· no account uses this address"]);
  });
});

describe("adding people to a group", () => {
  it("lets the group's owner add people by email and shows unknown addresses", async () => {
    let attempt = 0;
    const api = serve(testAdmin, {
      "PATCH /api/conversations/g_launch": () =>
        attempt++ === 0 ? apiError(400, "unknown_member", "No account uses nobody@example.com.") : { ...fixtureConversations.find((c) => c.id === "g_launch")!, ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam", "u_kit"] },
    });
    renderThread("g_launch", testAdmin);
    const header = await screen.findByRole("banner");
    await userEvent.click(within(header).getByRole("button", { name: "Members" }));
    const drawer = await screen.findByRole("dialog", { name: "Members" });
    await userEvent.type(within(drawer).getByLabelText("Add people by email"), "nobody@example.com");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(await within(drawer).findByText("nobody@example.com")).toBeTruthy();
    expect(within(drawer).getByText("· no account uses this address")).toBeTruthy();
    const field = within(drawer).getByLabelText("Add people by email");
    await userEvent.clear(field);
    await userEvent.type(field, "kit@example.com");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Added kit@example.com.")).toBeTruthy();
    // Only the new addresses: the server adds them to the list as it has it when saving.
    expect(api.writes().map((w) => w.body)).toEqual([{ addMemberEmails: ["nobody@example.com"] }, { addMemberEmails: ["kit@example.com"] }]);
  });

  const group = () => fixtureConversations.find((c) => c.id === "g_launch")!;
  const openMembers = async () => {
    const header = await screen.findByRole("banner");
    await userEvent.click(within(header).getByRole("button", { name: "Members" }));
    return screen.findByRole("dialog", { name: "Members" });
  };

  it("does not bring back someone who leaves while the addition is being saved", async () => {
    // The page shows Mo and Sam. Once Add is pressed, Sam leaves right after the panel reads the list, before
    // the save lands. The mock keeps the list the way the server does (PROTOCOL.md): `memberIds`/`memberEmails`
    // replace it, `addMemberEmails` adds to it as it is then.
    let roster = [testMember.id, "u_sam"];
    let saving = false;
    const idOf = (emails: string[] = []) => emails.map((email) => (email === "kit@example.com" ? "u_kit" : `u_${email}`));
    const api = serve(testAdmin, {
      "GET /api/conversations/g_launch": () => {
        const read = { ...group(), ownerId: testAdmin.id, memberIds: [...roster] };
        if (saving) roster = roster.filter((id) => id !== "u_sam");
        return read;
      },
      "PATCH /api/conversations/g_launch": (b) => {
        const patch = b as ConversationPatch;
        if (patch.memberIds || patch.memberEmails) roster = [...(patch.memberIds ?? []), ...idOf(patch.memberEmails)];
        for (const id of idOf(patch.addMemberEmails)) if (!roster.includes(id)) roster = [...roster, id];
        return { ...group(), ownerId: testAdmin.id, memberIds: [...roster] };
      },
    });
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    await userEvent.type(within(drawer).getByLabelText("Add people by email"), "kit@example.com");
    saving = true;
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Added kit@example.com.")).toBeTruthy();
    expect(roster).toEqual([testMember.id, "u_kit"]);
    expect(api.writes().map((w) => w.body)).toEqual([{ addMemberEmails: ["kit@example.com"] }]);
    expect((within(drawer).getByLabelText("Add people by email") as HTMLInputElement).value).toBe("");
  });

  it("leaves the address in the field when saving fails, and saves it on retry", async () => {
    let attempt = 0;
    const api = serve(testAdmin, {
      "PATCH /api/conversations/g_launch": () =>
        attempt++ === 0 ? apiError(503, "unavailable", "The server is busy. Try again.") : { ...group(), ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam", "u_kit"] },
    });
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    const field = within(drawer).getByLabelText("Add people by email") as HTMLInputElement;
    await userEvent.type(field, "kit@example.com");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect((await within(drawer).findByRole("alert")).textContent).toContain("The server is busy. Try again.");
    expect(field.value).toBe("kit@example.com");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Added kit@example.com.")).toBeTruthy();
    expect(field.value).toBe("");
    expect(api.writes().map((w) => w.body)).toEqual([{ addMemberEmails: ["kit@example.com"] }, { addMemberEmails: ["kit@example.com"] }]);
  });

  it("sends nothing for the owner's own address", async () => {
    const api = serve(testAdmin);
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    await userEvent.type(within(drawer).getByLabelText("Add people by email"), "Admin@Example.com");
    expect(within(drawer).getByText("You started this chat, so you're already in it.")).toBeTruthy();
    expect((within(drawer).getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(within(drawer).getByLabelText("Add people by email"), "{Enter}");
    expect(api.writes()).toEqual([]);
  });

  it("counts only the people who were not there yet", async () => {
    serve(testAdmin, { "PATCH /api/conversations/g_launch": () => ({ ...group(), ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam", "u_kit"] }) });
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    await userEvent.type(within(drawer).getByLabelText("Add people by email"), "kit@example.com, mo@example.com");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Added 1 person. The rest were already in this chat.")).toBeTruthy();
  });

  it("saves one addition at a time and keeps what was typed meanwhile", async () => {
    let release!: () => void;
    const saved = new Promise<void>((resolve) => (release = resolve));
    const api = serve(testAdmin, {
      "PATCH /api/conversations/g_launch": async () => (await saved, { ...group(), ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam", "u_kit"] }),
    });
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    const field = within(drawer).getByLabelText("Add people by email") as HTMLInputElement;
    await userEvent.type(field, "kit@example.com");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await userEvent.type(field, ", lee@example.com{Enter}");
    expect(api.writes()).toHaveLength(1);
    release();
    expect(await screen.findByText("Added kit@example.com.")).toBeTruthy();
    expect(field.value).toBe("kit@example.com, lee@example.com");
  });

  it("names what is not an email address and sends nothing until it is fixed", async () => {
    const api = serve(testAdmin, { "PATCH /api/conversations/g_launch": () => ({ ...group(), ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam", "u_kit"] }) });
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    const field = within(drawer).getByLabelText("Add people by email") as HTMLInputElement;
    await userEvent.type(field, "sam.example.com, kit@example.com");
    const problem = "“sam.example.com” is not an email address. Fix or remove it.";
    expect(within(drawer).queryByText(problem)).toBeNull();
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(within(drawer).getByText(problem)).toBeTruthy();
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(field);
    await userEvent.type(field, "{Enter}");
    expect(api.writes()).toEqual([]);
    await userEvent.clear(field);
    await userEvent.type(field, "kit@example.com{Enter}");
    expect(await screen.findByText("Added kit@example.com.")).toBeTruthy();
    expect(api.writes().map((w) => w.body)).toEqual([{ addMemberEmails: ["kit@example.com"] }]);
  });

  it("refuses an address the server would refuse, and sends a named address as the address alone", async () => {
    const api = serve(testAdmin, { "PATCH /api/conversations/g_launch": () => ({ ...group(), ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam", "u_kit"] }) });
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    const field = within(drawer).getByLabelText("Add people by email") as HTMLInputElement;
    await userEvent.type(field, "a@b");
    await userEvent.tab();
    expect(within(drawer).getByText("“a@b” is not an email address. Fix or remove it.")).toBeTruthy();
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(api.writes()).toEqual([]);
    await userEvent.clear(field);
    await userEvent.type(field, "Kit Lane <kit@example.com>");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Added kit@example.com.")).toBeTruthy();
    expect(api.writes().map((w) => w.body)).toEqual([{ addMemberEmails: ["kit@example.com"] }]);
  });

  it("says so when the person is already in the chat", async () => {
    serve(testAdmin, { "PATCH /api/conversations/g_launch": () => ({ ...group(), ownerId: testAdmin.id, memberIds: [testMember.id, "u_sam"] }) });
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    await userEvent.type(within(drawer).getByLabelText("Add people by email"), "mo@example.com");
    await userEvent.click(within(drawer).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("mo@example.com is already in this chat.")).toBeTruthy();
  });

  it("is not offered to someone who did not start the group", async () => {
    serve(testMember);
    renderThread("g_launch", testMember);
    const header = await screen.findByRole("banner");
    await userEvent.click(within(header).getByRole("button", { name: "Members" }));
    const drawer = await screen.findByRole("dialog", { name: "Members" });
    expect(within(drawer).queryByLabelText("Add people by email")).toBeNull();
  });});

describe("leaving a group", () => {
  const openMembers = async () => {
    const header = await screen.findByRole("banner");
    await userEvent.click(within(header).getByRole("button", { name: "Members" }));
    return screen.findByRole("dialog", { name: "Members" });
  };

  it("lets a member leave after confirming", async () => {
    const api = serve(testMember, { "POST /api/conversations/g_launch/leave": () => ({ ok: true }) });
    renderThread("g_launch", testMember);
    const drawer = await openMembers();
    await userEvent.click(within(drawer).getByRole("button", { name: "Leave group" }));
    expect(api.writes()).toEqual([]);
    await userEvent.click(within(drawer).getByRole("button", { name: "Cancel" }));
    await userEvent.click(within(drawer).getByRole("button", { name: "Leave group" }));
    await userEvent.click(within(drawer).getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("You left the group.")).toBeTruthy();
    expect(api.writes().map((w) => `${w.method} ${w.path}`)).toEqual(["POST /api/conversations/g_launch/leave"]);
  });

  it("is not offered to the person who started the group", async () => {
    serve(testAdmin);
    renderThread("g_launch", testAdmin);
    const drawer = await openMembers();
    expect(within(drawer).queryByRole("button", { name: "Leave group" })).toBeNull();
  });
});
