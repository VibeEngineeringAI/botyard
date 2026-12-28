import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoutingDecision, RoutingSummary } from "@botyard/core";
import { applyEventToCache } from "../../lib/events.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { mockApi, resetFetch, type Handler } from "../bots/testApi.ts";
import { ModelsLayout } from "../models/ModelsLayout.tsx";
import { atlas, balanced, decision, haiku, sonnet } from "../models/testkit.ts";
import { RoutingPage, SummaryView } from "./RoutingPage.tsx";
import type { RoutingTotals } from "./cost.ts";

afterEach(resetFetch);

const summary = (days: number): RoutingSummary => ({
  days,
  decisions: days * 10,
  byTier: { simple: days * 5, standard: days * 3, complex: days * 2 },
  byModel: [
    { provider: "prv_or", model: "anthropic/claude-haiku-5.5", profileId: "pf_haiku", decisions: days * 6, inputTokens: 40_000, outputTokens: 9_000, costUsd: 0.08 },
    { provider: "prv_or", model: "anthropic/claude-sonnet-5.5", profileId: "pf_sonnet", decisions: days * 4, inputTokens: 120_000, outputTokens: 30_000, costUsd: 0.81 },
  ],
  fallbacks: 2,
  escalations: 3,
});

const failed = decision("rd_2", {
  at: Date.UTC(2026, 10, 25, 12, 5),
  assessment: { ...decision("x").assessment!, score: 0.31, tier: "complex", rawTier: "simple", previousTier: "complex", reasons: ["held-by-step-down-rule", "short-simple-request"] },
  chosen: { profileId: "pf_haiku", provider: "prv_or", model: "anthropic/claude-haiku-5.5" },
  attempts: [
    { profileId: "pf_sonnet", provider: "prv_or", model: "anthropic/claude-sonnet-5.5", ok: false, error: "rate_limited", ms: 300 },
    { profileId: "pf_haiku", provider: "prv_or", model: "anthropic/claude-haiku-5.5", ok: true, ms: 900 },
  ],
  usedCheckpointId: "ck_1",
  contextTokens: 24_000,
});

function server(extra: Record<string, Handler> = {}) {
  const queries: URLSearchParams[] = [];
  let first: RoutingDecision[] = [failed];
  const api = mockApi({
    "GET /api/models/profiles": () => ({ items: [haiku, sonnet] }),
    "GET /api/models/policies": () => ({ items: [balanced] }),
    "GET /api/bots": () => ({ items: [atlas] }),
    "GET /api/routing/summary": (_b, url) => summary(Number(url.searchParams.get("days"))),
    "GET /api/routing/decisions": (_b, url) => {
      queries.push(url.searchParams);
      if (url.searchParams.get("cursor") === "c3") return { items: [decision("rd_oldest", { at: Date.UTC(2026, 10, 23) })] };
      if (url.searchParams.get("cursor") === "c2") return { items: [decision("rd_0", { at: Date.UTC(2026, 10, 24) })], cursor: "c3" };
      return { items: first, cursor: "c2" };
    },
    ...extra,
  });
  return { ...api, queries, setFirst: (d: RoutingDecision[]) => (first = d) };
}

const render = () =>
  renderWithProviders(
    <ModelsLayout>
      <RoutingPage />
    </ModelsLayout>,
    undefined,
    { path: "/routing" },
  );

describe("RoutingPage", () => {
  it("summarises the chosen period with a tier bar and a model table", async () => {
    server();
    render();
    const models = await screen.findByRole("table", { name: "Decisions per model" });
    expect(screen.getByText("70")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Simple 50%, Standard 30%, Complex 20%" })).toBeTruthy();
    expect(screen.getByText("$0.89")).toBeTruthy();
    const rows = within(models).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0]!.textContent)).toEqual(["Haikuanthropic/claude-haiku-5.5", "Sonnetanthropic/claude-sonnet-5.5"]);
    expect(rows[0]!.textContent).toContain("60%");
    await userEvent.click(screen.getByRole("radio", { name: "30 days" }));
    expect(await screen.findByText("300")).toBeTruthy();
  });

  it("lists decisions newest first, filters them and pages older ones", async () => {
    const api = server();
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    const row = within(table).getAllByRole("row")[1]!;
    expect(row.textContent).toContain("Atlas");
    expect(row.textContent).toContain("Complex0.31");
    expect(row.textContent).toContain("2 tries · rate limited");
    expect(row.textContent).toContain("1.2k / 300");

    await userEvent.click(screen.getByRole("button", { name: "Load older decisions" }));
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
    expect(api.queries.at(-1)!.get("cursor")).toBe("c2");

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by tier" }), "complex");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by bot" }), "bot_atlas");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by task" }), "tool-use");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Filter by model profile" }), "pf_haiku");
    await waitFor(() => {
      const q = api.queries.at(-1)!;
      expect(Object.fromEntries(q)).toEqual({ tier: "complex", botId: "bot_atlas", task: "tool-use", profileId: "pf_haiku", limit: "50" });
    });
  });

  it("refreshes when a routing decision arrives live", async () => {
    const api = server();
    const { client } = render();
    await screen.findByRole("table", { name: "Routing decisions" });
    await userEvent.click(screen.getByRole("button", { name: "Load older decisions" }));
    await waitFor(() => expect(within(screen.getByRole("table", { name: "Routing decisions" })).getAllByRole("row")).toHaveLength(3));
    await userEvent.click(screen.getByRole("button", { name: "Load older decisions" }));
    await waitFor(() => expect(within(screen.getByRole("table", { name: "Routing decisions" })).getAllByRole("row")).toHaveLength(4));
    api.setFirst([decision("rd_3", { at: Date.UTC(2026, 10, 25, 13), chosen: { provider: "prv_demo", model: "demo" }, attempts: [] }), failed]);
    // What the shell's event stream does with it (lib/events.ts); the page no longer subscribes itself.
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
    expect(api.calls.slice(before).map((call) => call.path).sort()).toEqual(["/api/routing/decisions", "/api/routing/summary"]);
    expect(api.queries.at(-1)!.has("cursor")).toBe(false);
    await waitFor(() => expect(within(screen.getByRole("table", { name: "Routing decisions" })).getAllByRole("row")).toHaveLength(5));
    expect(within(screen.getByRole("table", { name: "Routing decisions" })).getByText("Built-in demo model")).toBeTruthy();
  });

  it("explains a decision in the drawer without any message text, and pins its conversation", async () => {
    const api = server({ "PUT /api/conversations/conv_1/tier": () => ({ ok: true }) });
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await userEvent.click(within(table).getByRole("button", { name: /Open the decision from/ }));
    const drawer = await screen.findByRole("dialog", { name: "Routing decision" });
    const d = within(drawer);
    expect(d.getByText(/Message text is not available here by design/)).toBeTruthy();
    expect(d.getByRole("img", { name: /Complexity score 0\.31/ })).toBeTruthy();
    expect(d.getByText("The score alone gives Simple, but it was held at Complex by the step-down rule: it needs 3 easier turns in a row.")).toBeTruthy();
    expect(d.getByText("Held at the higher tier until enough easier turns in a row")).toBeTruthy();
    expect(d.getByText("Request length")).toBeTruthy();
    expect(d.getByText("640 characters")).toBeTruthy();
    const attempts = within(d.getByRole("region", { name: "Attempts" })).getAllByRole("listitem");
    expect(attempts.map((li) => li.textContent)).toEqual(["1Sonnetanthropic/claude-sonnet-5.5rate limited0.3s", "2Haikuanthropic/claude-haiku-5.5Answered0.9s"]);
    expect(d.getByText("A checkpoint summary stood in for them")).toBeTruthy();
    expect(d.getByText("24k tokens")).toBeTruthy();

    await userEvent.click(d.getByRole("button", { name: "Standard" }));
    await waitFor(() => expect(api.writes()).toEqual([{ method: "PUT", path: "/api/conversations/conv_1/tier", body: { tier: "standard" } }]));
    expect(d.getByRole("button", { name: "Standard" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(d.getByRole("button", { name: "Clear pin" }));
    await waitFor(() => expect(api.writes().at(-1)).toEqual({ method: "PUT", path: "/api/conversations/conv_1/tier", body: { tier: null } }));
    // The conversation itself is never requested.
    expect(api.calls.some((c) => c.path.startsWith("/api/conversations/conv_1") && c.method === "GET")).toBe(false);
  });

  it("labels no_credit attempt errors readably in both the table and the drawer", async () => {
    const outOfCredit = decision("rd_credit", {
      chosen: { profileId: "pf_haiku", provider: "prv_or", model: "anthropic/claude-haiku-5.5" },
      attempts: [
        { profileId: "pf_sonnet", provider: "prv_or", model: "anthropic/claude-sonnet-5.5", ok: false, error: "no_credit", ms: 200 },
        { profileId: "pf_haiku", provider: "prv_or", model: "anthropic/claude-haiku-5.5", ok: true, ms: 700 },
      ],
    });
    const api = server();
    api.setFirst([outOfCredit]);
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    const row = within(table).getAllByRole("row")[1]!;
    expect(row.textContent).toContain("2 tries · out of credit");

    await userEvent.click(within(table).getByRole("button", { name: /Open the decision from/ }));
    const drawer = within(await screen.findByRole("dialog", { name: "Routing decision" }));
    const attempts = within(drawer.getByRole("region", { name: "Attempts" })).getAllByRole("listitem");
    expect(attempts[0]!.textContent).toContain("Out of credit");
  });

  it("names the rolling window, marks a capped scan as partial and words estimates and unknown prices", async () => {
    const from = Date.UTC(2026, 10, 27, 0, 5);
    const totals: RoutingTotals = {
      ...summary(1),
      decisions: 10_000,
      turns: 4_000,
      from,
      to: from + 86_400_000,
      limited: true,
      byModel: [
        { provider: "prv_or", model: "anthropic/claude-haiku-5.5", profileId: "pf_haiku", decisions: 6_000, inputTokens: 40_000, outputTokens: 9_000, costUsd: 0.25, estimatedUsd: 0.25, unpricedRequests: 0, unpricedTokens: 0 },
        { provider: "prv_x", model: "house-model", decisions: 4_000, inputTokens: 1_000, outputTokens: 500, costUsd: 0, estimatedUsd: 0, unpricedRequests: 4_000, unpricedTokens: 1_500 },
      ],
    };
    renderWithProviders(<SummaryView summary={totals} profiles={new Map()} />);
    expect((await screen.findByText(/^The last 24 hours, to the minute: /)).textContent).toContain("Usage counts whole UTC hours");
    expect(screen.getByRole("status").textContent).toContain("only the newest 10,000 calls");
    expect(screen.getByText("10,000+")).toBeTruthy();
    expect(screen.getByText("Model calls, in 4,000+ answered turns")).toBeTruthy();
    // The total is an estimate, at least, and leaves the unpriced calls out rather than adding $0 for them.
    expect(screen.getByText("≈ $0.25+")).toBeTruthy();
    expect(screen.getByText(/\+ 4,000 calls with no price/)).toBeTruthy();
    const rows = within(screen.getByRole("table", { name: "Decisions per model" })).getAllByRole("row").slice(1);
    expect(within(rows[0]!).getAllByRole("cell").at(-1)!.textContent).toBe("≈ $0.25");
    expect(within(rows[1]!).getAllByRole("cell").at(-1)!.textContent).toBe("No price4,000 calls, 1.5k tokens");
  });

  it("keeps the estimate marker and the missing price on a call, in the table and the drawer", async () => {
    const estimated = decision("rd_e", { inputTokens: 1_000, outputTokens: 200, costUsd: 0.0042, costEstimated: true });
    const unknown = decision("rd_u", { at: Date.UTC(2026, 10, 25, 11), chosen: { provider: "prv_x", model: "house-model" }, inputTokens: 1_000, outputTokens: 200, costUsd: undefined, costEstimated: undefined });
    const api = server({ "GET /api/providers": () => ({ items: [{ id: "prv_x", kind: "openai-compatible", name: "House" }] }) });
    api.setFirst([estimated, unknown]);
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(within(rows[0]!).getAllByRole("cell").at(-1)!.textContent).toBe("≈ $0.0042");
    expect(within(rows[1]!).getAllByRole("cell").at(-1)!.textContent).toBe("No cost recorded");
    await userEvent.click(within(rows[0]!).getByRole("button", { name: /Open the decision from/ }));
    const drawer = within(await screen.findByRole("dialog", { name: "Routing decision" }));
    expect(drawer.getByText("≈ $0.0042 (estimated from a price list)")).toBeTruthy();
  });

  it("does not call an existing bot deleted when the bot list fails to load", async () => {
    server({ "GET /api/bots": () => Response.json({ error: { code: "service_unavailable", message: "The bots service is not available" } }, { status: 503 }) });
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await waitFor(() => expect(within(table).getAllByRole("row")[1]!.textContent).toContain("Bot name unavailable"));
    expect(screen.queryByText("Deleted bot")).toBeNull();
    await userEvent.click(within(table).getByRole("button", { name: /Open the decision from/ }));
    const drawer = within(await screen.findByRole("dialog", { name: "Routing decision" }));
    expect(drawer.getByText("Bot name unavailable")).toBeTruthy();
    expect(drawer.queryByText("Deleted bot")).toBeNull();
  });

  it("still calls a bot deleted once the bot list has loaded without it", async () => {
    server({ "GET /api/bots": () => ({ items: [] }) });
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await waitFor(() => expect(within(table).getAllByRole("row")[1]!.textContent).toContain("Deleted bot"));
  });

  it("does not call a bot deleted from one page of a longer bot list", async () => {
    server({ "GET /api/bots": () => ({ items: [], cursor: "more" }) });
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await waitFor(() => expect(within(table).getAllByRole("row")[1]!.textContent).toContain("Bot name unavailable"));
    expect(table.textContent).not.toContain("Deleted bot");
  });

  it("does not call a new bot deleted while the bot list is being fetched again", async () => {
    let release!: () => void;
    let calls = 0;
    server({
      "GET /api/bots": () => {
        // The first answer is from before the bot existed; the next one's body is held until released.
        if (++calls === 1) return { items: [] };
        const held = new Promise<void>((resolve) => (release = resolve));
        const body = new ReadableStream({
          start: (c) => void held.then(() => (c.enqueue(new TextEncoder().encode(JSON.stringify({ items: [atlas] }))), c.close())),
        });
        return new Response(body, { headers: { "content-type": "application/json" } });
      },
    });
    const { client } = render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await waitFor(() => expect(within(table).getAllByRole("row")[1]!.textContent).toContain("Deleted bot"));
    void client.invalidateQueries({ queryKey: ["bots"] });
    await waitFor(() => expect(within(table).getAllByRole("row")[1]!.textContent).toContain("Loading bot…"));
    expect(table.textContent).not.toContain("Deleted bot");
    release();
    await waitFor(() => expect(within(table).getAllByRole("row")[1]!.textContent).toContain(atlas.name));
  });

  it("tells two deleted bots apart", async () => {
    const api = server({ "GET /api/bots": () => ({ items: [] }) });
    api.setFirst([decision("rd_a", { botId: "bot_01aaaaaa111111" }), decision("rd_b", { botId: "bot_01bbbbbb222222" })]);
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    await waitFor(() => expect(within(table).getAllByRole("row")[1]!.textContent).toContain("Deleted bot · 111111"));
    expect(within(table).getAllByRole("row")[2]!.textContent).toContain("Deleted bot · 222222");
  });

  it("says how much of a mixed total was estimated and how much reported, and shows every cell's note", async () => {
    const mixed: RoutingTotals = {
      ...summary(1),
      byModel: [
        { provider: "prv_or", model: "anthropic/claude-haiku-5.5", profileId: "pf_haiku", decisions: 6, inputTokens: 40_000, outputTokens: 9_000, costUsd: 1, estimatedUsd: 0.4 },
        { provider: "prv_or", model: "anthropic/claude-sonnet-5.5", profileId: "pf_sonnet", decisions: 4, inputTokens: 1_000, outputTokens: 100, costUsd: 0, unpricedRequests: 4, unpricedTokens: 1_100 },
      ],
    };
    renderWithProviders(<SummaryView summary={mixed} profiles={new Map([[haiku.id, haiku], [sonnet.id, sonnet]])} />);
    expect((await screen.findAllByText("≈ $1.00")).length).toBeGreaterThan(0);
    expect(screen.getByText(/\$0\.40 estimated, \$0\.60 reported by the provider; \+ 4 calls with no price/)).toBeTruthy();
    const rows = within(screen.getByRole("table", { name: "Decisions per model" })).getAllByRole("row").slice(1);
    expect(within(rows[0]!).getAllByRole("cell").at(-1)!.textContent).toBe("≈ $1.00$0.40 estimated, $0.60 reported by the provider");
    // A cell with no amount still says, on the page and not only on hover, what it is made of.
    expect(within(rows[1]!).getAllByRole("cell").at(-1)!.textContent).toBe("No price4 calls, 1.1k tokens");
  });

  it("shows a call stored without a price as unpriced even after its profile gets a price", async () => {
    const unpriced = decision("rd_p", { chosen: { profileId: "pf_haiku", provider: "prv_or", model: "anthropic/claude-haiku-5.5" }, inputTokens: 1_000, outputTokens: 200, costUsd: undefined, costEstimated: undefined });
    const api = server({ "GET /api/models/profiles": () => ({ items: [{ ...haiku, price: { inputPerMTok: 1000, outputPerMTok: 1000 } }, sonnet] }) });
    api.setFirst([unpriced]);
    render();
    const table = await screen.findByRole("table", { name: "Routing decisions" });
    expect(within(within(table).getAllByRole("row")[1]!).getAllByRole("cell").at(-1)!.textContent).toBe("No cost recorded");
  });

  it("names calls whose cost is unknown or not counted yet instead of pricing them", async () => {
    const totals: RoutingTotals = {
      ...summary(1),
      byModel: [
        { provider: "prv_x", model: "late", decisions: 3, inputTokens: 30, outputTokens: 60, costUsd: 0.03, estimatedUsd: 0.03, unpricedRequests: 0, unpricedTokens: 0, unknownRequests: 1, pendingRequests: 1 },
        { provider: "prv_x", model: "old", decisions: 2, inputTokens: 20, outputTokens: 40, costUsd: 0, estimatedUsd: 0, unpricedRequests: 0, unpricedTokens: 0, unknownRequests: 2, pendingRequests: 0 },
      ],
    };
    renderWithProviders(<SummaryView summary={totals} profiles={new Map()} />);
    const rows = within(await screen.findByRole("table", { name: "Decisions per model" })).getAllByRole("row").slice(1);
    expect(within(rows[0]!).getAllByRole("cell").at(-1)!.textContent).toBe("≈ $0.03+ 1 call with a cost not on record, 1 call not counted yet");
    expect(within(rows[1]!).getAllByRole("cell").at(-1)!.textContent).toBe("Unknown2 calls with a cost not on record");
    expect(within(rows[1]!).getAllByRole("cell").at(-1)!.getAttribute("title")).toBe("2 calls with a cost not on record");
    expect(screen.getAllByText("≈ $0.03")).toHaveLength(2);
    expect(screen.getByText(/\+ 3 calls with a cost not on record, 1 call not counted yet/)).toBeTruthy();
  });
});
