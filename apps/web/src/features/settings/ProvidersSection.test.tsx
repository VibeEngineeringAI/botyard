import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicProvider } from "@botyard/core";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { policy } from "../models/testkit.ts";
import { presetSummary } from "./providerForm.ts";
import { ProvidersSection } from "./ProvidersSection.tsx";

afterEach(resetFetch);

const provider = (id: string, kind: PublicProvider["kind"], name: string): PublicProvider => ({ id, name, kind, headers: {}, hasApiKey: kind !== "mock", createdAt: 0, updatedAt: 0 });
const created = (body: unknown) => ({ ...(body as object), id: "prv_new", headers: {}, hasApiKey: true, createdAt: 0, updatedAt: 0 });
const setupResult = { profiles: [], policy: policy("mpl_std", "Standard", { isDefault: true }) };

async function addAnthropic() {
  renderWithProviders(<ProvidersSection />);
  await userEvent.click(await screen.findByRole("button", { name: "Add provider" }));
  const d = within(await screen.findByRole("dialog", { name: "Add a model provider" }));
  await userEvent.click(d.getByRole("radio", { name: /Anthropic/ }));
  await userEvent.type(d.getByRole("textbox", { name: "Name" }), "Claude");
  await userEvent.type(d.getByLabelText("API key"), "sk-ant-secret");
  return d;
}

describe("recommended models", () => {
  it("summarizes a preset, and has none for OpenAI-compatible servers or the demo", () => {
    expect(presetSummary("anthropic")).toBe("Fast: Claude Haiku 5.5 · Everyday: Claude Sonnet 5.5 · Heavy: Claude Opus 5.5");
    expect(presetSummary("openrouter")).toBe("OpenRouter Auto for every tier");
    expect(presetSummary("openai-compatible")).toBeUndefined();
    expect(presetSummary("mock")).toBeUndefined();
  });

  it("sets up a new provider's recommended models when it is added", async () => {
    const server = mockApi({ "GET /api/providers": () => ({ items: [] }), "POST /api/providers": created, "POST /api/models/quick-setup": () => setupResult });
    const d = await addAnthropic();
    const box = d.getByRole("checkbox", { name: /Set up recommended models automatically/ }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(d.getByText(/Fast: Claude Haiku 5\.5 · Everyday: Claude Sonnet 5\.5 · Heavy: Claude Opus 5\.5/)).toBeTruthy();
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(server.writes().map((w) => [w.path, w.body])).toEqual([
      ["/api/providers", { name: "Claude", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", headers: {}, apiKey: "sk-ant-secret" }],
      ["/api/models/quick-setup", { providerId: "prv_new" }],
    ]));
    expect(await screen.findByText("Recommended models for Claude are set up.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("adds SubQ with the native endpoint and recommended Savant profile", async () => {
    const server = mockApi({ "GET /api/providers": () => ({ items: [] }), "POST /api/providers": created, "POST /api/models/quick-setup": () => setupResult });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add provider" }));
    const d = within(await screen.findByRole("dialog", { name: "Add a model provider" }));
    await userEvent.click(d.getByRole("radio", { name: /SubQ/ }));
    await userEvent.type(d.getByRole("textbox", { name: "Name" }), "SubQ");
    await userEvent.type(d.getByLabelText("API key"), "fixture-subq");
    expect(d.getByText(/SubQ Savant 1.5 for every tier/)).toBeTruthy();
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(server.writes().map(w => [w.path, w.body])).toEqual([
      ["/api/providers", { name: "SubQ", kind: "subq", baseUrl: "https://api.subq.ai/v1", headers: {}, apiKey: "fixture-subq" }],
      ["/api/models/quick-setup", { providerId: "prv_new" }],
    ]));
  });

  it("adds the provider without models when unchecked, and never offers it for an OpenAI-compatible server", async () => {
    const server = mockApi({ "GET /api/providers": () => ({ items: [] }), "POST /api/providers": created });
    const d = await addAnthropic();
    await userEvent.click(d.getByRole("checkbox", { name: /Set up recommended models automatically/ }));
    await userEvent.click(d.getByRole("radio", { name: /OpenAI-compatible/ }));
    expect(d.queryByRole("checkbox", { name: /Set up recommended models/ })).toBeNull();
    await userEvent.click(d.getByRole("radio", { name: /Anthropic/ }));
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.writes().map((w) => w.path)).toEqual(["/api/providers"]);
  });

  it("keeps the added provider and says so when setting up its models fails", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [] }),
      "POST /api/providers": created,
      "POST /api/models/quick-setup": () => apiError(400, "invalid_request", "Model profile limit reached."),
    });
    const d = await addAnthropic();
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    expect(await screen.findByText(/Claude was added, but its recommended models weren't set up\. Model profile limit reached\./)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("sets up an existing provider's models from its card after asking", async () => {
    const server = mockApi({
      "GET /api/providers": () => ({ items: [provider("prv_claude", "anthropic", "Claude"), provider("prv_vllm", "openai-compatible", "vLLM"), provider("prv_demo", "mock", "Demo")] }),
      "POST /api/models/quick-setup": () => setupResult,
    });
    renderWithProviders(<ProvidersSection />);
    const buttons = await screen.findAllByRole("button", { name: "Quick setup models" });
    // Only the provider with recommended models has one.
    expect(buttons).toHaveLength(1);
    await userEvent.click(buttons[0]!);
    const d = within(await screen.findByRole("dialog", { name: "Set up Claude's recommended models?" }));
    expect(d.getByText(/Any per-task choices in that policy are replaced/)).toBeTruthy();
    await userEvent.click(d.getByRole("button", { name: "Cancel" }));
    expect(server.writes()).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Quick setup models" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Set up models" }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: "POST", path: "/api/models/quick-setup", body: { providerId: "prv_claude" } }]));
    expect(await screen.findByText("Standard now uses Claude's recommended models.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows why a quick setup failed and keeps the question open", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [provider("prv_claude", "anthropic", "Claude")] }),
      "POST /api/models/quick-setup": () => apiError(400, "invalid_request", "Provider prv_claude does not exist."),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Quick setup models" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "Set up models" }));
    expect((await d.findByRole("alert")).textContent).toContain("Provider prv_claude does not exist.");
  });
});

describe("testing a connection", () => {
  it("names every supported vendor when there are no providers", async () => {
    mockApi({ "GET /api/providers": () => ({ items: [] }) });
    renderWithProviders(<ProvidersSection />);
    expect(await screen.findByText(/Connect OpenRouter, OpenAI, Anthropic, Google Gemini, xAI Grok or your own OpenAI-compatible server/)).toBeTruthy();
  });

  it("won't add a vendor provider without its key", async () => {
    const server = mockApi({ "GET /api/providers": () => ({ items: [] }) });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add provider" }));
    const d = within(await screen.findByRole("dialog", { name: "Add a model provider" }));
    await userEvent.type(d.getByRole("textbox", { name: "Name" }), "Router");
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    expect(d.getByText("Enter your OpenRouter API key. OpenRouter refuses requests without one.")).toBeTruthy();
    expect(d.getByLabelText("API key").getAttribute("aria-invalid")).toBe("true");
    expect(server.writes()).toEqual([]);
  });

  it("tests a provider as soon as it is added and shows the outcome on its card", async () => {
    const items: PublicProvider[] = [];
    const server = mockApi({
      "GET /api/providers": () => ({ items }),
      "POST /api/providers": (body) => {
        const p = created(body) as PublicProvider;
        items.push(p);
        return p;
      },
      "POST /api/providers/:id/test": () => ({ ok: true, code: "ok", message: "Connected. The key works and 3 models are available.", latencyMs: 41 }),
    });
    const d = await addAnthropic();
    await userEvent.click(d.getByRole("checkbox", { name: /Set up recommended models automatically/ }));
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    expect(await screen.findByText("Connected. The key works and 3 models are available.")).toBeTruthy();
    expect(screen.getByText("Connection works")).toBeTruthy();
    expect(server.writes().map((w) => w.path)).toEqual(["/api/providers", "/api/providers/prv_new/test"]);
  });

  it.each([
    ["key_rejected", "API key rejected", "The API key was rejected. Check that it's correct and active.", "Replace the key"],
    ["no_key", "No API key", "No API key is saved for this provider.", "Add a key"],
  ])("shows a %s result with a way to fix the key", async (code, headline, message, fix) => {
    mockApi({
      "GET /api/providers": () => ({ items: [provider("prv_or", "openrouter", "OpenRouter")] }),
      "POST /api/providers/:id/test": () => ({ ok: false, code, message, latencyMs: 12 }),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(headline)).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: fix }));
    expect(await screen.findByRole("dialog", { name: "Edit OpenRouter" })).toBeTruthy();
  });

  it("says when a server answered without checking the key", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [provider("prv_vllm", "openai-compatible", "vLLM")] }),
      "POST /api/providers/:id/test": () => ({
        ok: true, code: "key_not_checked", message: "Connected, and 2 models are available. This server also answers without a key, so the saved key wasn't checked.",
      }),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connected, key not checked")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /key/ })).toBeNull();
  });
});

describe("what is left to spend", () => {
  const card = async (name: string) => within((await screen.findByText(name)).closest("li")!);

  it("shows OpenRouter's limit and credit, and warns when they run low or out", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [provider("ok", "openrouter", "Plenty"), provider("low", "openrouter", "Nearly"), provider("out", "openrouter", "Spent"), provider("free", "openrouter", "Unlimited")] }),
      "GET /api/providers/ok/balance": () => ({ limit: { limitUsd: 50, remainingUsd: 12.4, resets: "monthly" }, creditUsd: 31.2 }),
      "GET /api/providers/low/balance": () => ({ limit: { limitUsd: 50, remainingUsd: 4.99, resets: null }, creditUsd: null }),
      "GET /api/providers/out/balance": () => ({ limit: { limitUsd: 50, remainingUsd: -0.02, resets: "daily" }, creditUsd: 31.2 }),
      "GET /api/providers/free/balance": () => ({ limit: null, creditUsd: 3 }),
    });
    renderWithProviders(<ProvidersSection />);
    const ok = await card("Plenty");
    expect(await ok.findByText("$12.40 left of $50.00, resets monthly")).toBeTruthy();
    expect(ok.getByText("$31.20 left")).toBeTruthy();
    expect(ok.queryByText(/Running low|Nothing left/)).toBeNull();
    const low = await card("Nearly");
    expect(await low.findByText("Running low")).toBeTruthy();
    expect(low.getByText("$4.99 left of $50.00")).toBeTruthy();
    expect(low.getByText("Not shown to this key")).toBeTruthy();
    const out = await card("Spent");
    expect(await out.findByText("Nothing left")).toBeTruthy();
    expect(out.getByText("$0 left of $50.00, resets daily")).toBeTruthy();
    const free = await card("Unlimited");
    expect(await free.findByText("None on this key")).toBeTruthy();
    expect(free.getByText("Running low")).toBeTruthy();
  });

  it("shows an estimate for a monthly budget, and asks nothing where there is no budget or key", async () => {
    const budget = (id: string, name: string) => ({ ...provider(id, "openai", name), monthlyBudgetUsd: 40 });
    const server = mockApi({
      "GET /api/providers": () => ({ items: [budget("fine", "Fine"), budget("over", "Over"), provider("none", "anthropic", "No budget"), { ...provider("bare", "openrouter", "Bare"), hasApiKey: false }] }),
      "GET /api/providers/fine/balance": () => ({ budget: { limitUsd: 40, spentUsd: 10, unpricedRequests: 0 } }),
      "GET /api/providers/over/balance": () => ({ budget: { limitUsd: 40, spentUsd: 42.5, unpricedRequests: 1 } }),
    });
    renderWithProviders(<ProvidersSection />);
    const fine = await card("Fine");
    expect(await fine.findByText("≈ $30.00 left of $40.00")).toBeTruthy();
    expect(fine.getByText("Counts only what Botyard's bots spent this month.")).toBeTruthy();
    const over = await card("Over");
    expect(await over.findByText("Over budget")).toBeTruthy();
    expect(over.getByText("≈ $2.50 over $40.00")).toBeTruthy();
    expect(over.getByText(/without 1 call that had no price/)).toBeTruthy();
    expect(server.calls.map((c) => c.path).filter((path) => path.endsWith("/balance")).sort()).toEqual(["/api/providers/fine/balance", "/api/providers/over/balance"]);
  });

  it("says why a balance is missing", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [provider("bad", "openrouter", "Rejected"), provider("err", "openrouter", "Broken")] }),
      "GET /api/providers/bad/balance": () => ({ problem: "OpenRouter rejected the API key." }),
      "GET /api/providers/err/balance": () => apiError(404, "not_found", "Provider not found."),
    });
    renderWithProviders(<ProvidersSection />);
    expect(await screen.findByText("OpenRouter rejected the API key.")).toBeTruthy();
    expect(await screen.findByText(/Couldn't check it\. Provider not found\./)).toBeTruthy();
  });

  it("sets and clears a budget, refuses one that isn't an amount, and offers none for OpenRouter", async () => {
    const claude = { ...provider("prv_claude", "anthropic", "Claude"), baseUrl: "https://api.anthropic.com/v1", monthlyBudgetUsd: 25 };
    const server = mockApi({
      "GET /api/providers": () => ({ items: [claude] }),
      "GET /api/providers/prv_claude/balance": () => ({ budget: { limitUsd: 25, spentUsd: 1, unpricedRequests: 0 } }),
      "PATCH /api/providers/prv_claude": () => claude,
    });
    renderWithProviders(<ProvidersSection />);
    const open = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
      return within(await screen.findByRole("dialog"));
    };
    const save = async (d: Awaited<ReturnType<typeof open>>) => {
      await userEvent.click(d.getByRole("button", { name: "Save provider" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      return server.writes().at(-1)!.body as Record<string, unknown>;
    };
    const label = /Monthly budget/;

    let d = await open();
    expect((d.getByLabelText(label) as HTMLInputElement).value).toBe("25");
    expect(await save(d)).not.toHaveProperty("monthlyBudgetUsd");

    d = await open();
    await userEvent.clear(d.getByLabelText(label));
    await userEvent.type(d.getByLabelText(label), "lots");
    await userEvent.click(d.getByRole("button", { name: "Save provider" }));
    expect(d.getByText(/Enter an amount in US dollars/)).toBeTruthy();
    await userEvent.clear(d.getByLabelText(label));
    await userEvent.type(d.getByLabelText(label), "60.5");
    expect((await save(d)).monthlyBudgetUsd).toBe(60.5);

    d = await open();
    await userEvent.click(d.getByRole("radio", { name: /OpenRouter/ }));
    expect(d.queryByLabelText(label)).toBeNull();
    expect((await save(d)).monthlyBudgetUsd).toBeNull();
  });
});
