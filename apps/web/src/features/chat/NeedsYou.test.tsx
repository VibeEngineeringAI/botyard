import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot, PendingApprovalItem, PublicUser, Routine } from "@botyard/core";
import { fixtureBots } from "../../dev/fixtures.ts";
import { applyEventToCache } from "../../lib/events.ts";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { ChatsLayout } from "./ChatsLayout.tsx";
import { needsYou, type NeedsYouItem } from "./needsYou.ts";

beforeEach(() => localStorage.clear());
afterEach(resetFetch);

const ME = testAdmin.id;
const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({ ...fixtureBots[0]!, id, name: id, createdAt: 1, createdBy: ME, connectedBots: [], ...extra });
const routine = (id: string, extra: Partial<Routine> = {}): Routine => ({
  id, name: id, botId: "b_atlas", prompt: "Do it.", trigger: { type: "manual" }, enabled: true, createdBy: ME, createdAt: 1, updatedAt: 1, lastRunAt: 1000, lastRunStatus: "failed", ...extra,
});
const approval = (conversationId: string, extra: Partial<PendingApprovalItem> = {}): PendingApprovalItem => ({
  kind: "tool_approval", generation: 1, conversationId, conversationKind: "direct", conversationTitle: "Atlas", messageId: "m1", botId: "b_atlas", botName: "Atlas", requestedAt: 1000,
  calls: [{ toolCallId: "t1", approvalId: "a1", approvalHash: "h", toolName: "mcp_gmail__send", summary: "Use send from gmail" }],
  ...extra,
});

describe("needsYou", () => {
  const keys = (items: NeedsYouItem[]) => items.map((i) => i.key);
  const none = { viewer: testAdmin, approvals: [], routines: [], bots: [], dismissed: {} };

  it("puts approvals first, the soonest to expire on top, then failures, newest first, then requests", () => {
    const items = needsYou({
      ...none,
      approvals: [approval("c_open"), approval("c_late", { expiresAt: 900 }), approval("c_soon", { expiresAt: 100 })],
      routines: [routine("r_old", { lastRunAt: 1 }), routine("r_new", { lastRunAt: 2 })],
      bots: [bot("mine"), bot("theirs", { createdBy: "u_mo", connectedBots: ["mine"] })],
    });
    expect(keys(items)).toEqual(["approval:c_soon:1", "approval:c_late:1", "approval:c_open:1", "failure:r_new", "failure:r_old", "request:mine"]);
  });

  it("leaves out routines that are off, recovered, never ran, or were dismissed for that failure", () => {
    const routines = [
      routine("off", { enabled: false }),
      routine("fine", { lastRunStatus: "succeeded" }),
      routine("new", { lastRunAt: undefined, lastRunStatus: undefined }),
      routine("dismissed"),
      routine("failed_again", { lastRunAt: 1001 }),
    ];
    expect(keys(needsYou({ ...none, routines, dismissed: { dismissed: 1000, failed_again: 1000 } }))).toEqual(["failure:failed_again"]);
  });

  it.each<[string, Pick<PublicUser, "id" | "role">, string[]]>([
    ["an admin sees their own and what has no owner, not other people's", testAdmin, ["failure:mine", "failure:ownerless", "request:b_mine", "request:b_workspace"]],
    ["a member sees only their own", testMember, ["failure:members", "request:b_members"]],
  ])("%s", (_rule, viewer, expected) => {
    const routines = [routine("mine"), routine("ownerless", { createdBy: undefined }), routine("members", { createdBy: testMember.id })];
    const bots = [
      bot("b_mine"),
      bot("b_workspace", { createdBy: undefined }),
      bot("b_members", { createdBy: testMember.id }),
      bot("asker", { createdBy: "u_other", connectedBots: ["b_mine", "b_workspace", "b_members"] }),
    ];
    expect(keys(needsYou({ ...none, viewer, routines, bots }))).toEqual(expected);
  });

  it("drops a request once it is answered, or when either bot is archived", () => {
    const archived = { at: 1, by: ME, byName: "Ada", purgeAt: 2 };
    const asker = bot("asker", { createdBy: "u_mo", connectedBots: ["mine"] });
    expect(needsYou({ ...none, bots: [bot("mine"), asker] })).toHaveLength(1);
    expect(needsYou({ ...none, bots: [bot("mine", { connectedBots: ["asker"] }), asker] })).toEqual([]);
    expect(needsYou({ ...none, bots: [bot("mine", { archived }), asker] })).toEqual([]);
    expect(needsYou({ ...none, bots: [bot("mine"), { ...asker, archived }] })).toEqual([]);
  });
});

describe("Needs you above the chats", () => {
  const world = { bots: [bot("b_atlas", { name: "Atlas" })], approvals: [] as PendingApprovalItem[], routines: [] as Routine[] };
  const serve = (extra: Record<string, () => unknown> = {}) =>
    mockApi({
      "GET /api/bots": () => ({ items: world.bots }),
      "GET /api/conversations": () => ({ items: [] }),
      "GET /api/computers": () => ({ items: [] }),
      "GET /api/approvals": () => ({ items: world.approvals }),
      "GET /api/routines": () => ({ items: world.routines }),
      ...extra,
    });
  const show = () => renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  const card = () => screen.findByRole("region", { name: /^Needs you/ });
  beforeEach(() => {
    world.bots = [bot("b_atlas", { name: "Atlas" })];
    world.approvals = [];
    world.routines = [];
  });

  it("links each kind to where it is dealt with, and says what it is about", async () => {
    world.approvals = [approval("c_atlas")];
    world.routines = [routine("r_watch", { name: "Competitor watch" })];
    world.bots.push(bot("b_scout", { name: "Scout", createdBy: "u_mo", connectedBots: ["b_atlas"] }));
    serve();
    show();
    const links = within(await card());
    const waits = await links.findByRole("link", { name: /^Atlas needs approval/ });
    expect(waits.getAttribute("href")).toBe("/chats/c_atlas");
    expect(waits.textContent).toContain("Use send from gmail");
    const failed = await links.findByRole("link", { name: /^Competitor watch failed/ });
    expect(failed.getAttribute("href")).toBe("/routines/r_watch");
    expect(failed.textContent).toContain("Atlas · ");
    const asks = await links.findByRole("link", { name: /^Scout asks to connect/ });
    expect(asks.getAttribute("href")).toBe("/chats/bots/b_atlas/advanced#connections");
    expect(asks.textContent).toContain("To Atlas");
    expect(links.getByRole("heading").textContent).toContain("3");
    expect(links.getByRole("link", { name: "All approvals" }).getAttribute("href")).toBe("/approvals");
  });

  it("describes a takeover, several actions at once and a background run", async () => {
    const [call] = approval("x").calls;
    world.approvals = [
      approval("c_1", { requestedAt: 1, kind: "human_takeover", calls: [], takeover: { id: "h", reason: "Solve the sign-in puzzle", requestedAt: 1 } }),
      approval("c_2", { requestedAt: 2, calls: [call!, { ...call!, toolCallId: "t2" }, { ...call!, toolCallId: "t3" }] }),
      approval("c_3", { requestedAt: 3, conversationKind: "run", source: { kind: "routine", routineId: "r", runId: "n", name: "Morning brief", trigger: "schedule" } }),
    ];
    serve();
    show();
    const links = within(await card()).getAllByRole("link").map((l) => l.textContent);
    expect(links).toEqual([
      "All approvals",
      "Atlas needs you to take overSolve the sign-in puzzle",
      "Atlas needs approvalUse send from gmail, and 2 more",
      "Atlas needs approvalUse send from gmail · Morning brief",
    ]);
  });

  it("is not there when nothing waits, and without approvals does not offer their page", async () => {
    serve();
    const { unmount } = show();
    await screen.findByRole("button", { name: /^Atlas/ });
    expect(screen.queryByText("Needs you")).toBeNull();
    unmount();
    world.routines = [routine("r_watch")];
    show();
    expect(within(await card()).queryByRole("link", { name: "All approvals" })).toBeNull();
  });

  it("dismisses a failure until the next one, across a reload, and keeps keyboard focus in the list", async () => {
    world.routines = [routine("r_watch", { name: "Competitor watch" })];
    const api = serve();
    const { unmount } = show();
    await userEvent.click(within(await card()).getByRole("button", { name: "Dismiss: Competitor watch failed" }));
    expect(screen.queryByText("Needs you")).toBeNull();
    expect(document.activeElement?.contains(screen.getByRole("navigation", { name: "Conversations" }))).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect(api.writes()).toEqual([]);
    unmount();

    const { client } = show();
    await screen.findByRole("button", { name: /^Atlas/ });
    await waitFor(() => expect(api.calls.filter((c) => c.path === "/api/routines").length).toBe(2));
    expect(screen.queryByText("Needs you")).toBeNull();
    world.routines = [routine("r_watch", { name: "Competitor watch", lastRunAt: 2000 })];
    act(() => applyEventToCache(client, { type: "routine.changed", routineId: "r_watch" }));
    expect(within(await card()).getByText("Competitor watch failed")).toBeTruthy();
  });

  it("shows three and opens the rest on request", async () => {
    world.routines = [1, 2, 3, 4, 5].map((n) => routine(`r${n}`, { lastRunAt: n }));
    serve();
    show();
    const list = within(await card());
    expect(list.getAllByRole("listitem")).toHaveLength(3);
    await userEvent.click(list.getByRole("button", { name: "Show 2 more" }));
    expect(list.getAllByRole("listitem")).toHaveLength(5);
    await userEvent.click(list.getByRole("button", { name: "Show fewer" }));
    expect(list.getAllByRole("listitem")).toHaveLength(3);
  });

  it("makes way for a search", async () => {
    world.routines = [routine("r_search")];
    serve();
    show();
    await card();
    const search = screen.getByRole("searchbox", { name: "Search chats" });
    await userEvent.type(search, "at");
    expect(screen.queryByText("Needs you")).toBeNull();
    await userEvent.clear(search);
    expect(await card()).toBeTruthy();
  });

  it("says when it could not check, and a retry brings it back", async () => {
    let down = true;
    world.approvals = [approval("c_atlas")];
    serve({ "GET /api/approvals": () => (down ? apiError(500, "internal", "No.") : { items: world.approvals }) });
    show();
    const alert = await screen.findByRole("alert", undefined, { timeout: 5000 });
    expect(alert.textContent).toContain("Couldn't load approvals.");
    down = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(within(await card()).getByText("Atlas needs approval")).toBeTruthy();
  });
});
