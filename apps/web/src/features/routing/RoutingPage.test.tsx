import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoutingDecision, RoutingSummary } from "@botyard/core";
import { applyEventToCache } from "../../lib/events.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { mockApi, resetFetch, type Handler } from "../bots/testApi.ts";
import { ModelsLayout } from "../models/ModelsLayout.tsx";
import { atlas, balanced, decision, haiku, sonnet } from "../models/testkit.ts";
import { RoutingPage } from "./RoutingPage.tsx";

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
});
