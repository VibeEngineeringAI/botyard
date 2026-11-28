import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { idTime, idTimePart, type RoutingDecision } from "@botyard/core";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { mockApi, resetFetch } from "../bots/testApi.ts";
import { atlas, balanced, decision, haiku, sonnet } from "../models/testkit.ts";
import { RoutingPage } from "./RoutingPage.tsx";
import { SCAN_PAGES_PER_STEP } from "./useDecisionPages.ts";

afterEach(resetFetch);

const rare = { ...atlas, id: "bot_rare", name: "Rare" };
const BASE = Date.UTC(2026, 9, 1);
// `newId` never goes back in time within a process, so build ids for chosen start times directly.
const callId = (began: number, tail = "0") => `dec_${idTimePart(began)}${tail.padStart(16, "0")}`;
/** The id of the n-th call (a second apart), which carries when it began, as the server's do. */
const id = (n: number) => callId(BASE + n * 1000);
// `at` is when the call ended: later than the next calls began.
const entry = (n: number, botId = "bot_atlas") => decision(id(n), { at: BASE + n * 1000 + 15_000, botId });

/**
 * Stands in for the routing log: newest first, a bounded number of reads per request filtered afterwards (so a page
 * can be empty and still carry a cursor), and a positional cursor naming the next unread entry.
 */
function log(entries: RoutingDecision[], reads: number) {
  const queries: Record<string, string>[] = [];
  const api = mockApi({
    "GET /api/models/profiles": () => ({ items: [haiku, sonnet] }),
    "GET /api/models/policies": () => ({ items: [balanced] }),
    "GET /api/bots": () => ({ items: [atlas, rare] }),
    "GET /api/routing/summary": () => ({ days: 7, decisions: 0, byTier: {}, byModel: [], fallbacks: 0, escalations: 0 }),
    "GET /api/routing/decisions": (_b, url) => {
      const q = Object.fromEntries(url.searchParams);
      queries.push(q);
      const limit = Number(q.limit);
      const since = q.since === undefined ? -Infinity : Number(q.since);
      let i = q.cursor === undefined ? 0 : entries.findIndex((d) => d.id === q.cursor);
      const items: RoutingDecision[] = [];
      for (let read = 0; i < entries.length && read < reads && items.length < limit; i++, read++) {
        const d = entries[i]!;
        if ((!q.botId || d.botId === q.botId) && idTime(d.id) >= since) items.push(d);
      }
      return { items, ...(i < entries.length && { cursor: entries[i]!.id }) };
    },
  });
  return { ...api, queries, entries };
}

const render = () => renderWithProviders(<RoutingPage />, undefined, { path: "/routing" });
const decisionRows = (table: HTMLElement) => within(table).getAllByRole("row").filter((r) => r.querySelector("button[aria-label^='Open the decision']"));

describe("routing decision paging", () => {
  it("says the search is incomplete while a filtered scan has found nothing yet, and continues it a bounded step at a time", async () => {
    // 12,000 decisions; the one from the filtered bot is the oldest, on the 24th page of 500 reads.
    const entries = Array.from({ length: 12_000 }, (_, k) => entry(12_000 - k, k === 11_999 ? "bot_rare" : "bot_atlas"));
    const server = log(entries, 500);
    render();
    await screen.findByRole("table", { name: "Routing decisions" });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_rare");

    expect(await screen.findByText("No matches found yet")).toBeTruthy();
    expect(screen.queryByText("No decisions match")).toBeNull();
    expect(screen.getByText(/Searched 1 page of the log without a match/)).toBeTruthy();

    const filtered = () => server.queries.filter((q) => q.botId === "bot_rare");
    await userEvent.click(screen.getByRole("button", { name: "Search older decisions" }));
    await waitFor(() => expect(screen.getByText(/Searched 11 pages of the log without a match/)).toBeTruthy());
    expect(filtered()).toHaveLength(1 + SCAN_PAGES_PER_STEP);

    await userEvent.click(screen.getByRole("button", { name: "Search older decisions" }));
    await waitFor(() => expect(screen.getByText(/Searched 21 pages/)).toBeTruthy());
    expect(filtered()).toHaveLength(21);

    await userEvent.click(screen.getByRole("button", { name: "Search older decisions" }));
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await waitFor(() => expect(decisionRows(table)).toHaveLength(1));
    expect(within(table).getByText("Rare")).toBeTruthy();
    // It stopped at the match on page 24, which was the end of the log.
    expect(filtered()).toHaveLength(24);
    expect(screen.queryByRole("button", { name: /older decisions/ })).toBeNull();
    expect(screen.getByText("That is the oldest decision kept.")).toBeTruthy();
  });

  it("says nothing matches only when the whole log was searched", async () => {
    log([entry(2), entry(1)], 500);
    render();
    await screen.findByRole("table", { name: "Routing decisions" });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_rare");
    expect(await screen.findByText("No decisions match")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /older decisions/ })).toBeNull();
  });

  it("keeps the loaded pages when more newer calls arrive than one page holds, and fills the gap on request", async () => {
    const server = log(
      Array.from({ length: 600 }, (_, k) => entry(600 - k)),
      1000,
    );
    const { client } = render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    for (let page = 2; page <= 10; page++) {
      await userEvent.click(screen.getByRole("button", { name: "Load older decisions" }));
      await waitFor(() => expect(decisionRows(table)).toHaveLength(page * 50));
    }

    server.entries.unshift(...Array.from({ length: 51 }, (_, k) => entry(651 - k)));
    const before = server.queries.length;
    await act(() => client.invalidateQueries({ queryKey: qk.routing.all }));
    await waitFor(() => expect(within(table).getByText(/Newer decisions arrived/)).toBeTruthy());
    // The 50 newest on top, then everything that was loaded: nothing collapsed.
    expect(decisionRows(table)).toHaveLength(550);
    // Only the live page was asked for again.
    expect(server.queries.slice(before).map((q) => q.cursor)).toEqual([undefined]);

    await userEvent.click(within(table).getByRole("button", { name: "Load the missing decisions" }));
    await waitFor(() => expect(within(table).queryByText(/Newer decisions arrived/)).toBeNull());
    expect(decisionRows(table)).toHaveLength(551);
    const fill = server.queries.slice(before + 1);
    expect(fill).toHaveLength(1);
    // Bounded by when the newest loaded call began, not when it ended, or d601 would be skipped.
    expect(fill[0]).toMatchObject({ cursor: id(601), since: String(BASE + 600 * 1000) });
    const ids = decisionRows(table).map((r) => r.querySelector("button")!.getAttribute("aria-label"));
    expect(new Set(ids).size).toBe(ids.length);

    // Older pages carry on where the reader left off.
    await userEvent.click(screen.getByRole("button", { name: "Load older decisions" }));
    await waitFor(() => expect(decisionRows(table)).toHaveLength(601));
    expect(server.queries.at(-1)!.cursor).toBe(id(100));
  }, 30_000);

  it("does not restart a scan when the live page moves on mid-scan", async () => {
    const entries = Array.from({ length: 12_000 }, (_, k) => entry(12_000 - k, k === 11_999 ? "bot_rare" : "bot_atlas"));
    const server = log(entries, 500);
    const { client } = render();
    await screen.findByRole("table", { name: "Routing decisions" });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_rare");
    await userEvent.click(await screen.findByRole("button", { name: "Search older decisions" }));
    await waitFor(() => expect(screen.getByText(/Searched 11 pages/)).toBeTruthy());
    const reached = server.queries.at(-1)!;
    const restart = entries[1]!.id;
    const resume = entries[entries.findIndex((d) => d.id === reached.cursor) + 500]!.id;

    server.entries.unshift(...Array.from({ length: 120 }, (_, k) => entry(20_000 - k)));
    await act(() => client.invalidateQueries({ queryKey: qk.routing.all }));
    await waitFor(() => expect(screen.getAllByText(/Newer decisions arrived/).length).toBeGreaterThan(0));
    // The scan's progress stays on screen next to the gap.
    expect(screen.getByText("No matches found yet")).toBeTruthy();
    expect(screen.getByText(/Searched 12 pages of the log without a match/)).toBeTruthy();

    const before = server.queries.length;
    await userEvent.click(screen.getByRole("button", { name: "Search older decisions" }));
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(before));
    expect(server.queries[before]!.cursor).not.toBe(restart);
    expect(server.queries[before]!.cursor).toBe(resume);
  });

  it("does not say nothing matches while newer decisions above are not searched", async () => {
    const server = log(Array.from({ length: 600 }, (_, k) => entry(600 - k)), 500);
    const { client } = render();
    await screen.findByRole("table", { name: "Routing decisions" });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_rare");
    await userEvent.click(await screen.findByRole("button", { name: "Search older decisions" }));
    expect(await screen.findByText("No decisions match")).toBeTruthy();

    server.entries.unshift(...Array.from({ length: 600 }, (_, k) => entry(2_000 - k)));
    await act(() => client.invalidateQueries({ queryKey: qk.routing.all }));
    await waitFor(() => expect(screen.getAllByText(/Newer decisions arrived/).length).toBeGreaterThan(0));
    expect(screen.queryByText("No decisions match")).toBeNull();
    expect(screen.getByText("No matches found yet")).toBeTruthy();
    expect(screen.getByText(/Some newer decisions, above, .*have not been searched yet\./)).toBeTruthy();
  });

  it("joins on a shared row when the live page ends with a late-written decision", async () => {
    const server = log([entry(5), entry(4), entry(3), entry(2), entry(1)], 2);
    const { client } = render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await userEvent.click(screen.getByRole("button", { name: "Load older decisions" }));
    await waitFor(() => expect(decisionRows(table)).toHaveLength(4));
    // A call that began between the 4th and 5th finished only now, so the live page now ends with it.
    server.entries.splice(1, 0, decision(callId(BASE + 4500, "late"), { at: BASE + 20_000 }));
    await act(() => client.invalidateQueries({ queryKey: qk.routing.all }));
    await waitFor(() => expect(decisionRows(table)).toHaveLength(5));
    expect(within(table).queryByText(/Newer decisions arrived/)).toBeNull();
  });
});
