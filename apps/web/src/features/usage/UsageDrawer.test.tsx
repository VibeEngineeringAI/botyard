import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { idTime, idTimePart, type RoutingDecision } from "@botyard/core";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { decision, haiku, providers } from "../models/testkit.ts";
import { ZERO, type Group, type Span } from "./logic.ts";
import { UsageDrawer } from "./UsageDrawer.tsx";

afterEach(resetFetch);

const BASE = Date.UTC(2026, 10, 20);
/** A call that began `n` seconds after BASE; its id carries that time, as the server's do. */
const call = (n: number, botId = "bot_atlas") =>
  decision(`dec_${idTimePart(BASE + n * 1000)}${"0".repeat(16)}`, { at: BASE + n * 1000 + 15_000, botId, costUsd: 0.01 });

const span: Span = { bucket: "day", from: "2026-11-01", to: "2026-11-30", periods: [], since: BASE - 86_400_000, until: BASE + 30 * 86_400_000 };
const atlasRow: Group = { key: "bot_atlas", ref: { botId: "bot_atlas" }, total: { ...ZERO, requests: 54 }, byPeriod: new Map() };

/** The routing log behind the drawer: newest first, a bounded read per request filtered afterwards, a positional cursor. */
function log(entries: RoutingDecision[], reads: number) {
  const queries: Record<string, string>[] = [];
  let hold: Promise<void> | undefined;
  const api = mockApi({
    "GET /api/usage": () => ({ from: span.from, to: span.to, bucket: "all", by: [], rows: [], hourlyDays: 7 }),
    "GET /api/usage/subjects/:kind/:id": () => ({ kind: "bot", id: "bot_atlas", month: "2026-11", total: ZERO, days: {} }),
    "GET /api/providers": () => ({ items: providers }),
    "GET /api/models/profiles": () => ({ items: [haiku] }),
    "GET /api/routing/decisions": async (_b, url) => {
      const q = Object.fromEntries(url.searchParams);
      queries.push(q);
      if (hold && q.cursor) await hold;
      let i = q.cursor === undefined ? 0 : entries.findIndex((d) => d.id === q.cursor);
      const items: RoutingDecision[] = [];
      for (let read = 0; i < entries.length && read < reads && items.length < Number(q.limit); i++, read++) {
        const d = entries[i]!;
        if (d.botId === q.botId && idTime(d.id) >= Number(q.since) && idTime(d.id) < Number(q.until)) items.push(d);
      }
      return { items, ...(i < entries.length && { cursor: entries[i]!.id }) };
    },
  });
  return { ...api, queries, entries, holdCursorRequests: (until: Promise<void>) => (hold = until) };
}

const render = () =>
  renderWithProviders(
    <UsageDrawer
      group={atlasRow}
      dimension="bot"
      span={span}
      rangeLabel="Last 30 days"
      filters={{}}
      named={() => ({ label: "Atlas" })}
      onClose={() => {}}
      onOpenDecision={() => {}}
      onNarrow={() => {}}
    />,
  );
const callRows = (list: HTMLElement) => within(list).queryAllByRole("button", { name: /Atlas ·/ });

describe("UsageDrawer calls", () => {
  it("keeps loaded calls below a gap when more newer calls arrive than one page holds, and fills it on request", async () => {
    const server = log(
      Array.from({ length: 54 }, (_, k) => call(54 - k)),
      1000,
    );
    const { client } = render();
    const list = await screen.findByRole("list", { name: "Calls" });
    await waitFor(() => expect(callRows(list)).toHaveLength(20));
    await userEvent.click(screen.getByRole("button", { name: "Load older calls" }));
    await waitFor(() => expect(callRows(list)).toHaveLength(40));

    server.entries.unshift(...Array.from({ length: 21 }, (_, k) => call(75 - k)));
    await act(() => client.invalidateQueries({ queryKey: qk.usage.all }));
    await waitFor(() => expect(within(list).getByText(/Newer calls arrived/)).toBeTruthy());
    expect(callRows(list)).toHaveLength(60);

    // Older calls run out; the one call between the live page and the loaded ones is still said to be missing.
    await userEvent.click(screen.getByRole("button", { name: "Load older calls" }));
    await waitFor(() => expect(callRows(list)).toHaveLength(74));
    expect(screen.queryByRole("button", { name: "Load older calls" })).toBeNull();
    expect(screen.getByText("That is the oldest call kept.")).toBeTruthy();

    await userEvent.click(within(list).getByRole("button", { name: "Load the missing calls" }));
    await waitFor(() => expect(callRows(list)).toHaveLength(75));
    expect(within(list).queryByText(/Newer calls arrived/)).toBeNull();
    // The fill stays inside the drawer's range and starts at the newest loaded call's start.
    expect(server.queries.at(-1)).toMatchObject({ since: String(BASE + 54_000), until: String(span.until) });
  });

  it("does not let a gap fill and an older page run at once", async () => {
    const server = log(
      Array.from({ length: 54 }, (_, k) => call(54 - k)),
      1000,
    );
    const { client } = render();
    const list = await screen.findByRole("list", { name: "Calls" });
    await userEvent.click(await screen.findByRole("button", { name: "Load older calls" }));
    await waitFor(() => expect(callRows(list)).toHaveLength(40));
    server.entries.unshift(...Array.from({ length: 21 }, (_, k) => call(75 - k)));
    await act(() => client.invalidateQueries({ queryKey: qk.usage.all }));
    await within(list).findByText(/Newer calls arrived/);

    let release!: () => void;
    server.holdCursorRequests(new Promise<void>((resolve) => (release = resolve)));
    await userEvent.click(within(list).getByRole("button", { name: "Load the missing calls" }));
    const older = screen.getByRole("button", { name: "Load older calls" }) as HTMLButtonElement;
    await waitFor(() => expect(older.disabled).toBe(true));
    release();
    await waitFor(() => expect(within(list).queryByText(/Newer calls arrived/)).toBeNull());
    expect(older.disabled).toBe(false);
    expect(callRows(list)).toHaveLength(61);
  });

  it("says the search is incomplete when the newest page is empty but older calls remain", async () => {
    // Juno's calls fill the newest reads; Atlas's only call is further back.
    log([...Array.from({ length: 30 }, (_, k) => call(100 - k, "bot_juno")), call(1)], 10);
    render();
    expect(await screen.findByText("Searched 1 page of the log without a match. Older calls have not been searched yet.")).toBeTruthy();
    expect(screen.queryByText(/No single calls are stored/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Search older calls" }));
    const list = screen.getByRole("list", { name: "Calls" });
    await waitFor(() => expect(callRows(list)).toHaveLength(1));
  });
});

describe("UsageDrawer historical costs", () => {
  it("shows a past call's cost as it was recorded, never re-priced at today's prices", async () => {
    // Haiku is priced today ($1 / $5 per MTok). These calls were made before that price existed.
    const toHaiku = { profileId: "pf_haiku", provider: "prv_or", model: "anthropic/claude-haiku-5.5" };
    const unrecorded = decision(`dec_${idTimePart(BASE + 3000)}${"0".repeat(16)}`, {
      at: BASE + 3000,
      chosen: toHaiku,
      inputTokens: 100_000,
      outputTokens: 10_000,
      costUsd: undefined,
      costEstimated: undefined,
    });
    // Recorded at the price of its day; the model it went to has no price and no profile today.
    const recorded = decision(`dec_${idTimePart(BASE + 2000)}${"0".repeat(16)}`, {
      at: BASE + 2000,
      chosen: { provider: "prv_or", model: "vendor/retired" },
      costUsd: 0.2,
      costEstimated: true,
    });
    log([unrecorded, recorded], 1000);
    render();
    const list = await screen.findByRole("list", { name: "Calls" });
    await waitFor(() => expect(callRows(list)).toHaveLength(2));
    // Let the profiles and providers arrive: today's price must still not be applied.
    await waitFor(() => expect(within(callRows(list)[0]!).getByText("No cost recorded")).toBeTruthy());
    expect(within(callRows(list)[0]!).queryByText(/\$/)).toBeNull();
    expect(within(callRows(list)[1]!).getByText("≈ $0.20")).toBeTruthy();
    expect(within(list).queryByText("≈ $0.15")).toBeNull();
  });
});
