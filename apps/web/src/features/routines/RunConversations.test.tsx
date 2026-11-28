import { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationListItem } from "@botyard/core";
import { api as client, setFetch } from "../../lib/api.ts";
import { applyEventToCache } from "../../lib/events.ts";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { markInboxRead, runListKey } from "../chat/inbox.ts";
import { apiError, fakeApi } from "../computers/testApi.ts";
import { RoutinesPage } from "./RoutinesPage.tsx";

afterEach(() => {
  vi.restoreAllMocks();
  setFetch((...a) => globalThis.fetch(...a));
});

const bots = { items: [{ id: "b_atlas", name: "Atlas", role: "Research", color: "#3867C8", glyph: "circle", computer: { enabled: true } }] };
const now = Date.now();
// A run of a routine that has since been deleted: the server still serves its
// transcript and lists it under ?kind=run, but the routine and its run history are gone.
const orphan = (id: string, over: Partial<ConversationListItem> = {}): ConversationListItem => ({
  id, kind: "run", title: "Morning brief", botIds: ["b_atlas"], maxBotTurns: 3, memberIds: [], unread: 0,
  createdAt: now - 60_000, updatedAt: now - 60_000, lastMessageAt: now - 60_000, ...over,
});

describe("run conversations of deleted routines", () => {
  it("lists them from ?kind=run, only once opened, with links to the transcript", async () => {
    const api = fakeApi({
      "GET /api/routines": { items: [] },
      "GET /api/routines/rtn_gone/runs": () => apiError(404, "not_found", "Routine not found."),
      "GET /api/webhooks": { items: [] },
      "GET /api/bots": bots,
      "GET /api/conversations": (r: { query: URLSearchParams }) =>
        r.query.get("cursor") === "c2"
          ? { items: [orphan("conv_old", { title: "Weekly digest", botIds: ["b_gone"] })] }
          : { items: [orphan("conv_run", { unread: 2 })], cursor: "c2" },
    });
    const user = userEvent.setup();
    renderWithProviders(<RoutinesPage />);
    expect(await screen.findByText("No routines yet")).toBeTruthy();
    // Collapsed: the routine list alone does not load anyone's run conversations.
    expect(api.calls.some((c) => c.path === "/api/conversations")).toBe(false);

    const toggle = screen.getByRole("button", { name: "Run conversations" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/including routines that were deleted/)).toBeTruthy();

    const list = await screen.findByRole("list", { name: "Run conversations" });
    const link = await within(list).findByRole("link", { name: "Morning brief" });
    expect(link.getAttribute("href")).toBe("/chats/conv_run");
    expect(within(list).getByText("2 new")).toBeTruthy();
    expect(within(list).getByText("Atlas")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Load older" }));
    expect((await within(list).findByRole("link", { name: "Weekly digest" })).getAttribute("href")).toBe("/chats/conv_old");
    expect(within(list).getByText("Deleted bot")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull();

    const listed = api.calls.filter((c) => c.path === "/api/conversations");
    expect(listed.map((c) => [c.query.get("kind"), c.query.get("cursor")])).toEqual([["run", null], ["run", "c2"]]);
    // The deleted routine's own run history is never asked for.
    expect(api.calls.some((c) => c.path.startsWith("/api/routines/rtn_gone"))).toBe(false);
  });

  it("says so when there are none", async () => {
    fakeApi({ "GET /api/routines": { items: [] }, "GET /api/webhooks": { items: [] }, "GET /api/bots": bots, "GET /api/conversations": { items: [] } });
    const user = userEvent.setup();
    renderWithProviders(<RoutinesPage />);
    await user.click(await screen.findByRole("button", { name: "Run conversations" }));
    expect(await screen.findByText("No run conversations.")).toBeTruthy();
  });

  it("is refreshed by chat events but stays out of the Inbox's own pages", () => {
    expect(runListKey.slice(0, qk.conversations.list.length)).toEqual([...qk.conversations.list]);
    expect(runListKey.slice(0, qk.conversations.inboxPages.length)).not.toEqual([...qk.conversations.inboxPages]);
  });

  describe("read acknowledgments", () => {
    let unread = 2;
    const routes = () => ({
      "GET /api/routines": { items: [] }, "GET /api/webhooks": { items: [] }, "GET /api/bots": bots,
      "GET /api/conversations": () => ({ items: [orphan("conv_run", { unread })] }),
    });
    const queryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
    async function openList(qc: QueryClient) {
      const user = userEvent.setup();
      const view = renderWithProviders(<RoutinesPage />, qc);
      await user.click(await screen.findByRole("button", { name: "Run conversations" }));
      return { view, list: await screen.findByRole("list", { name: "Run conversations" }) };
    }

    it("clears the count after open, read and Back, even if a refetch lands mid-read", async () => {
      unread = 2;
      fakeApi(routes());
      const qc = queryClient();
      const { view, list } = await openList(qc);
      expect(await within(list).findByText("2 new")).toBeTruthy();

      // Opening the transcript marks it read (what useMarkRead does on the chat page).
      let ack!: () => void;
      vi.spyOn(client.conversations, "read").mockReturnValue(new Promise((resolve) => (ack = () => resolve({ ok: true }))));
      const reading = markInboxRead(qc, "conv_run");
      await waitFor(() => expect(within(list).queryByText("2 new")).toBeNull());
      // A refetch answered before the server committed the read must not bring the old count back.
      await act(() => qc.refetchQueries({ queryKey: runListKey }));
      expect(within(list).queryByText("2 new")).toBeNull();
      unread = 0;
      ack();
      await reading;
      view.unmount();

      // Back: the remounted list shows the cached rows without the stale count.
      const back = await openList(qc);
      expect(await within(back.list).findByRole("link", { name: "Morning brief" })).toBeTruthy();
      expect(within(back.list).queryByText(/new$/)).toBeNull();
    });

    it("clears the count when another tab reads it", async () => {
      unread = 1;
      fakeApi(routes());
      const qc = queryClient();
      const { list } = await openList(qc);
      expect(await within(list).findByText("1 new")).toBeTruthy();
      act(() => applyEventToCache(qc, { type: "inbox.read", conversationId: "conv_run", userId: testAdmin.id }));
      await waitFor(() => expect(within(list).queryByText("1 new")).toBeNull());
    });
  });
});
