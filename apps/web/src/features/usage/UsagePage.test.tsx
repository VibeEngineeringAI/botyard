import { onlineManager, QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskKind, UsageCounters, UsageDimension, UsageReport, UsageRow, UsageSubjectMonth } from "@botyard/core";
import { getSessionToken, setSessionToken } from "../../lib/connection.ts";
import { applyEventToCache } from "../../lib/events.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, mockApi, resetFetch, type Handler } from "../../test/mockApi.ts";
import { atlas, decision, haiku, providers } from "../models/testkit.ts";
import { ZERO, type UsageSearch } from "./logic.ts";
import { UsagePage } from "./UsagePage.tsx";

afterEach(() => {
  resetFetch();
  onlineManager.setOnline(true);
});

const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

interface Entry extends UsageCounters {
  /** The UTC day; `hour` places it within the day for hourly reports. */
  period: string;
  hour?: string;
  userId: string | null;
  botId: string;
  provider: string;
  model: string;
  task: TaskKind;
}
const entry = (over: Partial<Entry>): Entry => ({ ...ZERO, period: today, userId: "u_admin", botId: "bot_atlas", provider: "prv_or", model: haiku.model, task: "chat", requests: 1, ...over });

/** Ada chats with Atlas on a priced model (partly estimated); Mo uses a model with no price; a routine belongs to nobody. */
const entries: Entry[] = [
  entry({ requests: 10, inputTokens: 40_000, cacheReadTokens: 12_000, outputTokens: 4_000, costUsd: 2, estimatedUsd: 0.5 }),
  entry({ period: yesterday, requests: 5, inputTokens: 20_000, outputTokens: 1_000, costUsd: 1, task: "tool-use" }),
  entry({ userId: "u_member", botId: "bot_juno", provider: "prv_local", model: "local/tiny", requests: 4, failed: 1, inputTokens: 9_000, outputTokens: 1_000, unpricedRequests: 3, unpricedTokens: 10_000 }),
  entry({ userId: null, botId: "bot_juno", task: "unattended", requests: 2, inputTokens: 3_000, outputTokens: 500, costUsd: 0.25 }),
];

function server(data: Entry[] = entries, overrides: Record<string, Handler> = {}) {
  const reports: URLSearchParams[] = [];
  const callQueries: URLSearchParams[] = [];
  let current = data;
  const report = (query: URLSearchParams): UsageReport => {
    const by = (query.get("by") ?? "").split(",").filter(Boolean) as UsageDimension[];
    const bucket = query.get("bucket") as UsageReport["bucket"];
    const groups = new Map<string, UsageRow>();
    for (const e of current) {
      if (query.has("userId") && (query.get("userId") === "none" ? e.userId !== null : e.userId !== query.get("userId"))) continue;
      if ((query.get("botId") ?? e.botId) !== e.botId || (query.get("model") ?? e.model) !== e.model || (query.get("task") ?? e.task) !== e.task) continue;
      const group = {
        ...(bucket === "all" ? {} : { period: bucket === "hour" ? `${e.period}T${e.hour ?? "00"}` : bucket === "month" ? e.period.slice(0, 7) : e.period }),
        ...(by.includes("user") ? { userId: e.userId } : {}),
        ...(by.includes("bot") ? { botId: e.botId } : {}),
        ...(by.includes("model") || by.includes("provider") ? { provider: e.provider } : {}),
        ...(by.includes("model") ? { model: e.model } : {}),
        ...(by.includes("task") ? { task: e.task } : {}),
      };
      const key = JSON.stringify(Object.values(group));
      const row = groups.get(key) ?? { ...group, ...ZERO };
      for (const field of Object.keys(ZERO) as (keyof UsageCounters)[]) row[field] += e[field];
      groups.set(key, row);
    }
    return { from: query.get("from")!, to: query.get("to")!, bucket, by, rows: [...groups.values()], hourlyDays: 7 };
  };
  let failures = 0;
  const api = mockApi({
    "GET /api/usage": (_b, url) => {
      reports.push(url.searchParams);
      if (failures > 0 && url.searchParams.get("bucket") !== "all") {
        failures--;
        return apiError(503, "unavailable", "The usage service is down.");
      }
      return report(url.searchParams);
    },
    "GET /api/usage/subjects/:kind/:id": (_b, url): UsageSubjectMonth => ({
      kind: "user", id: url.pathname.split("/").at(-1)!, month: today.slice(0, 7),
      total: { ...ZERO, requests: 40, costUsd: 7.5, estimatedUsd: 1 }, days: { [today.slice(8)]: { ...ZERO, requests: 10, costUsd: 2 } },
    }),
    "GET /api/routing/decisions": (_b, url) => {
      callQueries.push(url.searchParams);
      return { items: [decision("rd_1", { at: Date.now() - 60_000, costUsd: 0.2, costEstimated: true }), decision("rd_2", { at: Date.now() - 120_000, task: "title", costUsd: undefined, inputTokens: 900, outputTokens: 12 })] };
    },
    "GET /api/users": () => ({ items: [{ id: "u_admin", name: "Ada Admin" }, { id: "u_member", name: "Mo Member" }] }),
    "GET /api/bots": () => ({ items: [atlas, { ...atlas, id: "bot_juno", name: "Juno" }] }),
    "GET /api/providers": () => ({ items: providers }),
    "GET /api/models/profiles": () => ({ items: [haiku] }),
    "GET /api/models/policies": () => ({ items: [] }),
    ...overrides,
  });
  return { ...api, reports, callQueries, set: (next: Entry[]) => (current = next), fail: (times: number) => (failures = times), main: () => reports.filter((q) => q.get("bucket") !== "all").at(-1)! };
}

/** The page with its address state held here, as the route holds it in the URL. */
function Harness({ initial = { range: "30d", by: "user" } }: { initial?: UsageSearch }) {
  const [search, setSearch] = useState<UsageSearch>(initial);
  return (
    <>
      <output data-testid="search">{JSON.stringify(search)}</output>
      <UsagePage search={search} onSearch={setSearch} />
    </>
  );
}
const search = () => JSON.parse(screen.getByTestId("search").textContent!) as UsageSearch;
const rowsOf = (table: HTMLElement) => within(table).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell").map((cell) => cell.textContent));

describe("UsagePage", () => {
  it("shows spend, tokens and requests for the range, with estimates and unknown costs said as such", async () => {
    const api = server();
    renderWithProviders(<Harness />);
    const table = await screen.findByRole("table", { name: "Usage by person" });
    expect(Object.fromEntries(api.main())).toMatchObject({ bucket: "day", by: "user", to: today });

    const charts = screen.getByRole("region", { name: "Usage over time" });
    expect(within(charts).getByText("≈ $3.25")).toBeTruthy();
    expect(within(charts).getByText("$0.50 estimated from published or your own prices, $2.75 reported by the provider.")).toBeTruthy();
    expect(within(charts).getByText("Not included: 3 calls (10k tokens) with no price on record.")).toBeTruthy();
    expect(within(charts).getByText("78.5k")).toBeTruthy();
    expect(within(charts).getByText("72k in, 6.5k out. 12k of the input was read from a provider's cache.")).toBeTruthy();
    expect(within(charts).getByText("21")).toBeTruthy();
    expect(within(charts).getByText("1 got no answer from any model.")).toBeTruthy();
    expect(within(charts).getAllByRole("img").map((chart) => chart.getAttribute("aria-label"))).toEqual(["Spend per day by person", "Tokens per day by person", "Requests per day by person"]);
    expect(within(screen.getByRole("list", { name: "Colours by person" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Ada Admin", "Mo Member", "No person"]);

    // Highest spend first; a model with no price is "No price", never $0.
    expect(rowsOf(table)).toEqual([
      ["Ada Admin", "1565k tok", "60k", "12k", "5k", "≈ $3.00"],
      ["No personWork in conversations that belong to nobody", "23.5k tok", "3k", "—", "500", "$0.25"],
      ["Mo Member", "410k tok", "9k", "—", "1k", "No price3 calls, 10k tokens"],
      ["Total", "21", "72k", "12k", "6.5k", "≈ $3.25+ 3 calls with no price"],
    ]);
  });

  it("splits by another dimension, narrows with the filters, and sorts and searches the table", async () => {
    const api = server();
    renderWithProviders(<Harness />);
    await screen.findByRole("table", { name: "Usage by person" });

    await userEvent.click(screen.getByRole("radio", { name: "Model" }));
    const models = await screen.findByRole("table", { name: "Usage by model" });
    expect(api.main().get("by")).toBe("model");
    expect(rowsOf(models).map((cells) => cells[0])).toEqual(["HaikuOpenRouter · anthropic/claude-haiku-5.5", "local/tinyRemoved provider · local", "Total"]);

    await userEvent.click(within(models).getByRole("button", { name: "Requests" }));
    await userEvent.click(within(models).getByRole("button", { name: "Requests" }));
    expect(rowsOf(models).map((cells) => cells[1])).toEqual(["410k tok", "1768.5k tok", "21"]);
    expect(within(models).getByRole("columnheader", { name: /Requests/ }).getAttribute("aria-sort")).toBe("ascending");

    await userEvent.type(screen.getByRole("textbox", { name: "Find a model" }), "tiny");
    expect(rowsOf(models)).toHaveLength(1);
    await userEvent.clear(screen.getByRole("textbox", { name: "Find a model" }));

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_juno");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by person" }), "none");
    await waitFor(() => expect(Object.fromEntries(api.main())).toMatchObject({ by: "model", botId: "bot_juno", userId: "none" }));
    await waitFor(() => expect(rowsOf(screen.getByRole("table", { name: "Usage by model" }))).toHaveLength(1));
    expect(search()).toEqual({ range: "30d", by: "model", botId: "bot_juno", userId: "none" });

    await userEvent.click(screen.getByRole("radio", { name: "12 months" }));
    await waitFor(() => expect(api.main().get("bucket")).toBe("month"));
    expect(api.main().get("from")!.endsWith("-01")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /Clear filters/ }));
    expect(search()).toEqual({ range: "12m", by: "model" });
  });

  it("opens a row: its figures, this month, what it is made of and the calls behind it", async () => {
    const api = server();
    renderWithProviders(<Harness />);
    const table = await screen.findByRole("table", { name: "Usage by person" });
    await userEvent.click(within(table).getByRole("button", { name: "Details for Ada Admin" }));
    const drawer = within(await screen.findByRole("dialog", { name: "Ada Admin" }));
    expect(search().open).toBe("u_admin");

    expect(within(drawer.getByRole("region", { name: "Totals" })).getByText("≈ $3.00")).toBeTruthy();
    const month = await drawer.findByRole("region", { name: "This month" });
    await waitFor(() => expect(month.textContent).toContain("≈ $7.50 · 40 requests"));
    expect(month.textContent).toContain("$2.00 · 10 requests");
    expect(api.calls.some((c) => c.path === "/api/usage/subjects/user/u_admin")).toBe(true);

    const byTask = await drawer.findByRole("region", { name: "By task" });
    expect(within(byTask).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Chat10 · 44k tok≈ $2.00", "Tool use5 · 21k tok$1.00"]);
    expect(Object.fromEntries(api.reports.find((q) => q.get("by") === "bot,model,task")!)).toMatchObject({ bucket: "all", userId: "u_admin" });

    // The calls are asked for with the row's own filter and the page's range.
    const calls = await drawer.findByRole("list", { name: "Calls" });
    const asked = Object.fromEntries(api.callQueries.at(-1)!);
    expect(asked).toMatchObject({ userId: "u_admin", limit: "20" });
    expect(Number(asked.until) - Number(asked.since)).toBe(30 * 86_400_000);
    expect(within(calls).getAllByRole("button").map((b) => b.textContent)).toEqual([expect.stringContaining("≈ $0.20"), expect.stringContaining("No cost recorded")]);

    await userEvent.click(within(calls).getAllByRole("button")[0]!);
    const one = await screen.findByRole("dialog", { name: "Routing decision" });
    expect(within(one).getByText(/Message text is not available here by design/)).toBeTruthy();
    await userEvent.click(within(one).getByRole("button", { name: "Close" }));

    // Back on the row; narrowing the page to it filters by the person and splits by bot.
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Ada Admin" })).getByRole("button", { name: "Show only this on the page" }));
    expect(search()).toEqual({ range: "30d", by: "bot", userId: "u_admin" });
    expect(await screen.findByRole("table", { name: "Usage by bot" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("draws no spend chart when nothing in the view has a known cost", async () => {
    server();
    renderWithProviders(<Harness initial={{ range: "30d", by: "bot", userId: "u_member" }} />);
    await screen.findByRole("table", { name: "Usage by bot" });
    const charts = within(screen.getByRole("region", { name: "Usage over time" }));
    expect(charts.getByText("No price")).toBeTruthy();
    expect(charts.getByText("3 calls (10k tokens) with no price on record, so the cost is not known.")).toBeTruthy();
    expect(charts.getByText(/Nothing in this view has a known cost/)).toBeTruthy();
    // Tokens and requests are still drawn; spend is not, because an empty chart would say "nothing was spent".
    expect(charts.getAllByRole("img").map((chart) => chart.getAttribute("aria-label"))).toEqual(["Tokens per day by bot", "Requests per day by bot"]);
  });

  it("opens a usage chart and reads the series in the enlarged view", async () => {
    server();
    renderWithProviders(<Harness initial={{ range: "7d", by: "bot" }} />);
    const label = "Requests per day by bot";
    await userEvent.click(await screen.findByRole("img", { name: label }));
    const dialog = within(screen.getByRole("dialog", { name: label }));
    await userEvent.click(dialog.getByRole("button", { name: "Zoom in" }));
    dialog.getByRole("img", { name: label }).focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(dialog.getByRole("img").getAttribute("aria-describedby")).toBeTruthy();
    expect(dialog.getByLabelText("Zoom level").textContent).toBe("150%");
  });

  it("reads out one column of a chart with the arrow keys", async () => {
    server();
    renderWithProviders(<Harness initial={{ range: "7d", by: "bot" }} />);
    const chart = await screen.findByRole("img", { name: "Requests per day by bot" });
    chart.focus();
    await userEvent.keyboard("{ArrowLeft}");
    const plot = within(chart.parentElement!);
    expect((await plot.findByRole("status")).textContent).toMatch(/Juno6Atlas10Total16$/);
    await userEvent.keyboard("{ArrowLeft}");
    expect(plot.getByRole("status").textContent).toMatch(/Atlas5$/);
    await userEvent.keyboard("{Escape}");
    expect(plot.queryByRole("status")).toBeNull();
  });

  it("says so when there is nothing in the range, and refreshes when a call is recorded", async () => {
    const api = server([]);
    const { client } = renderWithProviders(<Harness />);
    // Each chart and the table say it.
    expect(await screen.findAllByText("No calls in this period")).toHaveLength(4);
    expect(within(screen.getByRole("region", { name: "Usage over time" })).getByText("$0")).toBeTruthy();
    api.set(entries);
    const before = api.calls.length;
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 30; i++) {
        applyEventToCache(client, { type: "routing.decision", decisionId: String(i) });
        await act(() => vi.advanceTimersByTimeAsync(1000));
      }
      await act(() => vi.advanceTimersByTimeAsync(10));
    } finally {
      vi.useRealTimers();
    }
    expect(api.calls.slice(before).map((call) => call.path)).toEqual(["/api/usage", "/api/usage"]);
    expect(await screen.findByRole("table", { name: "Usage by person" })).toBeTruthy();
  });

  describe("names that are slow or cannot be read", () => {
    /** A response held back until the test lets it go. */
    function held<T>(value: T) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      return { handler: async () => (await gate, value), release };
    }

    it("shows the id while the names are on their way, then the names, never calling anyone removed", async () => {
      const users = held({ items: [{ id: "u_admin", name: "Ada Admin" }, { id: "u_member", name: "Mo Member" }] });
      server(entries, { "GET /api/users": users.handler });
      renderWithProviders(<Harness />);
      const table = await screen.findByRole("table", { name: "Usage by person" });
      expect(rowsOf(table).map((cells) => cells[0])).toEqual(["u_adminLooking up the name…", "No personWork in conversations that belong to nobody", "u_memberLooking up the name…", "Total"]);
      expect(table.textContent).not.toContain("Removed person");

      // The drawer opened before the names arrive is titled with the id, and takes the name when it comes.
      await userEvent.click(within(table).getByRole("button", { name: "Details for u_admin" }));
      expect(await screen.findByRole("dialog", { name: "u_admin" })).toBeTruthy();
      await act(async () => users.release());
      expect(await screen.findByRole("dialog", { name: "Ada Admin" })).toBeTruthy();
      expect(rowsOf(screen.getByRole("table", { name: "Usage by person" })).map((cells) => cells[0])).toEqual(["Ada Admin", "No personWork in conversations that belong to nobody", "Mo Member", "Total"]);
    });

    it("keeps the ids when the lists cannot be read: not allowed, offline or a server error", async () => {
      server(entries, {
        "GET /api/users": () => apiError(403, "forbidden", "Only an admin can see the people here."),
        "GET /api/bots": () => Promise.reject(new TypeError("Failed to fetch")),
        "GET /api/providers": () => apiError(500, "internal", "Something went wrong."),
      });
      renderWithProviders(<Harness />);
      const people = await screen.findByRole("table", { name: "Usage by person" });
      await waitFor(() => expect(rowsOf(people)[0]![0]).toBe("u_adminName not available right now"));
      expect(within(screen.getByRole("list", { name: "Colours by person" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["u_admin", "u_member", "No person"]);

      await userEvent.click(within(people).getByRole("button", { name: "Details for u_admin" }));
      const drawer = within(await screen.findByRole("dialog", { name: "u_admin" }));
      const byBot = await drawer.findByRole("region", { name: "By bot" });
      await waitFor(() => expect(within(byBot).getAllByRole("listitem").map((li) => li.textContent?.split(/\d/)[0])).toEqual(["bot_atlas"]));
      await userEvent.click(drawer.getByRole("button", { name: "Close" }));

      await userEvent.click(screen.getByRole("radio", { name: "Bot" }));
      const bots = await screen.findByRole("table", { name: "Usage by bot" });
      expect(rowsOf(bots).map((cells) => cells[0])).toEqual(["bot_atlasName not available right now", "bot_junoName not available right now", "Total"]);
      expect(within(screen.getByRole("combobox", { name: "Filter by bot" })).getAllByRole("option").map((o) => o.textContent)).toEqual(expect.arrayContaining(["bot_atlas", "bot_juno"]));

      await userEvent.click(screen.getByRole("radio", { name: "Model" }));
      const models = await screen.findByRole("table", { name: "Usage by model" });
      expect(rowsOf(models).map((cells) => cells[0])).toEqual(["Haikuprv_or · anthropic/claude-haiku-5.5", "local/tinyprv_local", "Total"]);
      expect(document.body.textContent).not.toMatch(/Removed person|Deleted bot|Removed provider/);
    });

    it("calls someone removed only once a whole list has answered without them", async () => {
      server(entries, {
        "GET /api/users": () => ({ items: [{ id: "u_admin", name: "Ada Admin" }] }),
        // A list that says there is more to read is not proof that a bot is gone.
        "GET /api/bots": () => ({ items: [atlas], cursor: "next" }),
      });
      renderWithProviders(<Harness />);
      const people = await screen.findByRole("table", { name: "Usage by person" });
      await waitFor(() => expect(rowsOf(people).map((cells) => cells[0])).toEqual(["Ada Admin", "No personWork in conversations that belong to nobody", "Removed person · memberu_member", "Total"]));
      await userEvent.click(screen.getByRole("radio", { name: "Bot" }));
      const bots = await screen.findByRole("table", { name: "Usage by bot" });
      expect(rowsOf(bots).map((cells) => cells[0])).toEqual(["Atlas", "bot_junoName not available right now", "Total"]);
    });

    it("does not call a newcomer removed while the list is fetched again", async () => {
      let answer: Promise<unknown> = Promise.resolve({ items: [{ id: "u_admin", name: "Ada Admin" }] });
      server(entries, { "GET /api/users": () => answer });
      const { client } = renderWithProviders(<Harness />);
      const people = await screen.findByRole("table", { name: "Usage by person" });
      await waitFor(() => expect(rowsOf(people)[2]![0]).toBe("Removed person · memberu_member"));

      // Mo has just joined: the older list does not name them, the fresher one will.
      let release!: () => void;
      answer = new Promise<void>((resolve) => (release = resolve)).then(() => ({ items: [{ id: "u_admin", name: "Ada Admin" }, { id: "u_member", name: "Mo Member" }] }));
      // Not awaited: the refetch stays open until the test lets the answer go.
      act(() => void client.invalidateQueries({ queryKey: ["users"] }));
      await waitFor(() => expect(rowsOf(people)[2]![0]).toBe("u_memberLooking up the name…"));
      await act(async () => release());
      await waitFor(() => expect(rowsOf(people)[2]![0]).toBe("Mo Member"));
    });
  });

  describe("leaving the page while a name list is still loading", () => {
    afterEach(() => setSessionToken(null));

    /** Like `fetch`: an aborted request rejects; otherwise it answers 401 once the test lets it go. */
    function heldUnauthorized() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let asked = 0;
      const handler: Handler = (_body, _url, init) =>
        new Promise((resolve, reject) => {
          asked++;
          init?.signal?.addEventListener("abort", () => reject(new DOMException("The request was aborted.", "AbortError")));
          void gate.then(() => resolve(apiError(401, "unauthorized", "Sign in again.")));
        });
      return { handler, release, asked: () => asked };
    }

    const lists = [
      ["people", "GET /api/users"],
      ["bots", "GET /api/bots"],
      ["providers", "GET /api/providers"],
      ["model profiles", "GET /api/models/profiles"],
    ] as const;

    it.each(lists)("a first fetch of the %s cut short by leaving does not end the next session", async (_name, route) => {
      setSessionToken("tok_old");
      const held = heldUnauthorized();
      server(entries, { [route]: held.handler });
      const { unmount } = renderWithProviders(<Harness />);
      await screen.findByRole("table", { name: "Usage by person" });
      await waitFor(() => expect(held.asked()).toBeGreaterThan(0));

      unmount();
      setSessionToken("tok_new");
      held.release();
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(getSessionToken()).toBe("tok_new");
    });

    it.each(lists)("a refetch of cached %s cut short by leaving does not end the next session", async (_name, route) => {
      setSessionToken("tok_old");
      let held: ReturnType<typeof heldUnauthorized> | undefined;
      const answers = server(entries);
      const first = await (await answers.fetch(`/api${route.slice("GET /api".length)}`)).json();
      server(entries, { [route]: (...args) => (held ? held.handler(...args) : first) });
      const { client, unmount } = renderWithProviders(<Harness />);
      await screen.findByRole("table", { name: "Usage by person" });
      await waitFor(() => expect(client.getQueryCache().getAll().every((q) => q.state.fetchStatus === "idle")).toBe(true));

      held = heldUnauthorized();
      act(() => void client.invalidateQueries());
      await waitFor(() => expect(held!.asked()).toBeGreaterThan(0));
      unmount();
      setSessionToken("tok_new");
      held.release();
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(getSessionToken()).toBe("tok_new");
    });
  });
});

describe("UsagePage when the report cannot be fetched yet", () => {
  const hour = new Date().toISOString().slice(11, 13);
  /** 37 calls, all in this UTC hour: in every range, daily, hourly and monthly. */
  const thirtySeven = [entry({ hour, requests: 37, inputTokens: 37_000, outputTokens: 3_700, costUsd: 3.7 })];
  const charts = () => within(screen.getByRole("region", { name: "Usage over time" }));
  /** The headline figure of a metric card. */
  const requests = () => charts().getByRole("heading", { name: "Requests" }).nextElementSibling!.textContent;
  const hourly = (api: ReturnType<typeof server>) => api.reports.filter((q) => q.get("bucket") === "hour");

  it("does not fold daily rows into hourly periods offline, and shows the 37 calls once reconnected", async () => {
    const api = server(thirtySeven);
    renderWithProviders(<Harness />);
    await screen.findByRole("table", { name: "Usage by person" });
    expect(requests()).toBe("37");

    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("radio", { name: "24 hours" }));
    expect(await screen.findByText("You are offline")).toBeTruthy();
    expect(screen.getByText("The figures for this view load when the connection is back.")).toBeTruthy();
    // No unconfirmed zero: neither the charts nor the table say there were no calls, and no old figure is shown.
    expect(screen.queryByText("No calls in this period")).toBeNull();
    expect(screen.queryByRole("region", { name: "Usage over time" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(hourly(api)).toHaveLength(0);

    act(() => onlineManager.setOnline(true));
    await screen.findByRole("table", { name: "Usage by person" });
    expect(hourly(api)).toHaveLength(1);
    expect(screen.queryByText("You are offline")).toBeNull();
    expect(requests()).toBe("37");
    expect(charts().getAllByRole("img").map((chart) => chart.getAttribute("aria-label"))).toEqual(["Spend per hour by person", "Tokens per hour by person", "Requests per hour by person"]);
    expect(screen.queryByText("No calls in this period")).toBeNull();
  });

  it("shows a view already loaded when offline, saying when it was loaded, and refreshes it on reconnect", async () => {
    const api = server(thirtySeven);
    renderWithProviders(<Harness initial={{ range: "24h", by: "user" }} />);
    await screen.findByRole("table", { name: "Usage by person" });
    await userEvent.click(screen.getByRole("radio", { name: "30 days" }));
    await waitFor(() => expect(api.main().get("bucket")).toBe("day"));
    await screen.findByRole("table", { name: "Usage by person" });

    act(() => onlineManager.setOnline(false));
    const before = hourly(api).length;
    await userEvent.click(screen.getByRole("radio", { name: "24 hours" }));
    // The cached hourly report is complete and this view's own: shown, and said to be possibly out of date.
    expect(await screen.findByText(/You are offline\. These figures were loaded at \d{1,2}:\d\d [AP]M and may be out of date\./)).toBeTruthy();
    expect(requests()).toBe("37");
    expect(hourly(api)).toHaveLength(before);

    api.set([entry({ hour, requests: 40 })]);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(requests()).toBe("40"));
    expect(screen.queryByText(/You are offline/)).toBeNull();
  });

  it("does not show another filter's totals offline: it waits, and then shows the filtered figures", async () => {
    server(entries);
    renderWithProviders(<Harness />);
    await screen.findByRole("table", { name: "Usage by person" });
    act(() => onlineManager.setOnline(false));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_juno");
    expect(await screen.findByText("You are offline")).toBeTruthy();
    expect(screen.queryByText("≈ $3.25")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(requests()).toBe("6"));
    expect(charts().queryByText("≈ $3.25")).toBeNull();
  });

  it("does not fold one split's rows by another offline", async () => {
    const api = server(entries);
    renderWithProviders(<Harness />);
    await screen.findByRole("table", { name: "Usage by person" });
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("radio", { name: "Bot" }));
    expect(await screen.findByText("You are offline")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(api.reports.some((q) => q.get("by") === "bot")).toBe(false);
    act(() => onlineManager.setOnline(true));
    const bots = await screen.findByRole("table", { name: "Usage by bot" });
    expect(rowsOf(bots).map((cells) => cells[0])).toEqual(["Atlas", "Juno", "Total"]);
  });

  it("says the previous view is shown while loading and retrying, and shows an error rather than old figures", async () => {
    const api = server(entries);
    const client = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 40 } } });
    renderWithProviders(<Harness />, client);
    await screen.findByRole("table", { name: "Usage by person" });

    // Same kind of period: the previous figures stay, dimmed and said to be the previous view's, while it retries.
    api.fail(1);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_juno");
    expect(await screen.findByText("Could not load this view yet. Trying again. The figures below are from the previous view.")).toBeTruthy();
    await waitFor(() => expect(requests()).toBe("6"));
    expect(screen.queryByText(/previous view/)).toBeNull();

    // Both tries fail: an error with a way to try again, not the previous filter's totals.
    api.fail(2);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by person" }), "u_member");
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/The usage service is down/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Usage over time" })).toBeNull();
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByRole("table", { name: "Usage by person" });
    expect(requests()).toBe("4");
  });

  it("keeps a loaded view when a refresh fails, saying so", async () => {
    const api = server(entries);
    const { client } = renderWithProviders(<Harness />);
    await screen.findByRole("table", { name: "Usage by person" });
    api.fail(1);
    await act(() => client.refetchQueries({ queryKey: ["usage", "report"] }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Could not refresh: .*The usage service is down.* These figures were loaded at \d{1,2}:\d\d [AP]M\./);
    expect(charts().getByText("≈ $3.25")).toBeTruthy();
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("does not say 'No calls' on a chart whose metric is zero where calls were made", async () => {
    server([entry({ hour, requests: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 })]);
    renderWithProviders(<Harness initial={{ range: "24h", by: "bot" }} />);
    await screen.findByRole("table", { name: "Usage by bot" });
    expect(screen.queryByText("No calls in this period")).toBeNull();
    expect(charts().getByText("Calls in this period cost nothing")).toBeTruthy();
    expect(charts().getByText("No tokens counted in this period")).toBeTruthy();

    // The column with the free call reads "$0"; a column with no calls still reads "No calls".
    const spendChart = charts().getByRole("img", { name: "Spend per hour by bot" });
    spendChart.focus();
    await userEvent.keyboard("{ArrowLeft}");
    const plot = within(spendChart.parentElement!);
    expect((await plot.findByRole("status")).textContent).toMatch(/\$0$/);
    await userEvent.keyboard("{ArrowLeft}");
    expect(plot.getByRole("status").textContent).toMatch(/No calls$/);
  });

  it("says it is offline on a first visit with nothing loaded, and loads on reconnect", async () => {
    const api = server(thirtySeven);
    onlineManager.setOnline(false);
    renderWithProviders(<Harness />);
    expect(await screen.findByText("You are offline")).toBeTruthy();
    expect(screen.queryByText("No calls in this period")).toBeNull();
    expect(api.reports).toHaveLength(0);
    act(() => onlineManager.setOnline(true));
    await screen.findByRole("table", { name: "Usage by person" });
    expect(requests()).toBe("37");
  });

  it("says it is offline rather than repeating a failed refresh that cannot be tried again yet", async () => {
    const api = server(entries);
    const { client } = renderWithProviders(<Harness />);
    await screen.findByRole("table", { name: "Usage by person" });
    api.fail(1);
    await act(() => client.refetchQueries({ queryKey: ["usage", "report"] }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    act(() => onlineManager.setOnline(false));
    expect(await screen.findByText(/You are offline\. These figures were loaded at/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(charts().getByText("≈ $3.25")).toBeTruthy();
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(screen.queryByText(/You are offline/)).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes a row's details while the figures are the previous view's, and reopens them for this view", async () => {
    server(entries);
    renderWithProviders(<Harness />);
    const table = await screen.findByRole("table", { name: "Usage by person" });
    await userEvent.click(within(table).getByRole("button", { name: "Details for Ada Admin" }));
    expect(await screen.findByRole("dialog", { name: "Ada Admin" })).toBeTruthy();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("radio", { name: "7 days" }));
    expect(await screen.findByText("You are offline")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(search().open).toBe("u_admin");
    act(() => onlineManager.setOnline(true));
    expect(await screen.findByRole("dialog", { name: "Ada Admin" })).toBeTruthy();
  });

  it("reads 'No price' for a spend column whose calls have no price", async () => {
    server([entry({ requests: 2, costUsd: 1 }), entry({ period: yesterday, requests: 3, inputTokens: 900, unpricedRequests: 3, unpricedTokens: 900, provider: "prv_local", model: "local/tiny" })]);
    renderWithProviders(<Harness initial={{ range: "7d", by: "bot" }} />);
    await screen.findByRole("table", { name: "Usage by bot" });
    const spendChart = charts().getByRole("img", { name: "Spend per day by bot" });
    spendChart.focus();
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    expect((await within(spendChart.parentElement!).findByRole("status")).textContent).toMatch(/No price$/);
  });
});
