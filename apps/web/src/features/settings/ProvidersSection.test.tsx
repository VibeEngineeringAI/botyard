import { StrictMode } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicProvider } from "@botyard/core";
import { setApiBaseUrl } from "../../lib/connection.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { policy } from "../models/testkit.ts";
import { clearPendingFinish, formatKeyStatus, rememberConnectIntent } from "./openrouterConnect.ts";
import { presetSummary, providerToDraft, toProviderPatch } from "./providerForm.ts";
import { ProvidersSection } from "./ProvidersSection.tsx";

afterEach(() => {
  resetFetch();
  sessionStorage.clear();
  setApiBaseUrl(null);
  delete (globalThis as { botyardDesktop?: unknown }).botyardDesktop;
  vi.restoreAllMocks();
});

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
    expect(presetSummary("anthropic")).toBe("Fast: Claude Haiku 5.5 · Everyday: Claude Sonnet 5.6 · Heavy: Claude Opus 5.6");
    expect(presetSummary("openrouter")).toBe("Fast: GPT-6 Luna · Everyday: Claude Sonnet 5.6 · Heavy: Claude Opus 5.6");
    expect(presetSummary("openai-compatible")).toBeUndefined();
    expect(presetSummary("mock")).toBeUndefined();
  });

  it("sets up a new provider's recommended models when it is added", async () => {
    const server = mockApi({ "GET /api/providers": () => ({ items: [] }), "POST /api/providers": created, "POST /api/models/quick-setup": () => setupResult });
    const d = await addAnthropic();
    const box = d.getByRole("checkbox", { name: /Set up recommended models automatically/ }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(d.getByText(/Fast: Claude Haiku 5\.5 · Everyday: Claude Sonnet 5\.6 · Heavy: Claude Opus 5\.6/)).toBeTruthy();
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(server.writes().map((w) => [w.path, w.body])).toEqual([
      ["/api/providers", { name: "Claude", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", headers: {}, apiKey: "sk-ant-secret" }],
      ["/api/models/quick-setup", { providerId: "prv_new" }],
    ]));
    expect(await screen.findByText("Recommended models for Claude are set up.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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
    await userEvent.click(d.getByRole("button", { name: "Use an API key instead" }));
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

  it("shows key status after a test, and handles key_limited (neutral) and no_credit (error)", async () => {
    expect(formatKeyStatus({ usedUsd: 25.5, limitUsd: 100, limitReset: "monthly", expiresAt: Date.UTC(2027, 11, 31) })).toBe(
      "$25.50 of $100 used this month · expires 31 Dec 2027",
    );
    expect(formatKeyStatus({ usedUsd: 25.5 })).toBe("$25.50 used · no limit on this key");

    mockApi({
      "GET /api/providers": () => ({
        items: [
          provider("prv_or", "openrouter", "OpenRouter"),
          provider("prv_lim", "anthropic", "Anthropic"),
          provider("prv_empty", "openai", "OpenAI"),
        ],
      }),
      "POST /api/providers/prv_or/test": () => ({
        ok: true,
        code: "ok",
        message: "Connected.",
        key: { usedUsd: 25.5, limitUsd: 100, limitReset: "monthly", expiresAt: Date.UTC(2027, 11, 31) },
      }),
      "POST /api/providers/prv_lim/test": () => ({
        ok: true,
        code: "key_limited",
        message: "The key works, but it can't list models.",
      }),
      "POST /api/providers/prv_empty/test": () => ({
        ok: false,
        code: "no_credit",
        message: "No credit left on this account.",
      }),
    });
    renderWithProviders(<ProvidersSection />);
    const buttons = await screen.findAllByRole("button", { name: "Test connection" });
    await userEvent.click(buttons[0]!);
    expect(await screen.findByText("$25.50 of $100 used this month · expires 31 Dec 2027")).toBeTruthy();

    await userEvent.click(buttons[1]!);
    const limitedHeading = await screen.findByText("Key works, can't list models");
    expect(limitedHeading.className).not.toContain("text-danger");

    await userEvent.click(buttons[2]!);
    const noCreditHeading = await screen.findByText("Out of credit");
    expect(noCreditHeading.className).toContain("text-danger");
  });
});

describe("Connect with OpenRouter", () => {
  it("sends origin in a normal browser tab and redirects in the same tab", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({
      ...window.location,
      assign,
      protocol: "http:",
      origin: "http://localhost:3000",
      href: "http://localhost:3000/models/providers",
    });
    const server = mockApi({
      "GET /api/providers": () => ({ items: [] }),
      "POST /api/providers/openrouter/connect": () => ({
        url: "https://openrouter.ai/auth?state=st_redir",
        state: "st_redir",
        mode: "redirect",
        expiresAt: Date.now() + 600_000,
      }),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add provider" }));
    const d = within(await screen.findByRole("dialog", { name: "Add a model provider" }));
    expect(d.getByText(/You sign in at OpenRouter and approve a key, nothing to copy/)).toBeTruthy();
    await userEvent.click(d.getByRole("button", { name: "Connect with OpenRouter" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://openrouter.ai/auth?state=st_redir"));
    expect(server.writes()).toEqual([
      { method: "POST", path: "/api/providers/openrouter/connect", body: { origin: "http://localhost:3000" } },
    ]);
    // Only non-secret intent is kept in sessionStorage.
    const raw = sessionStorage.getItem("botyard.openrouter.connect.st_redir");
    expect(raw ? JSON.parse(raw) : null).toEqual({ mode: "new", setUpModels: true });
  });

  it("omits origin in bearer mode and in desktop apps, and finishes code mode without storing the code", async () => {
    setApiBaseUrl("https://api.other.example");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const items: PublicProvider[] = [];
    const server = mockApi({
      "GET /api/providers": () => ({ items }),
      "POST /api/providers/openrouter/connect": () => ({
        url: "https://openrouter.ai/auth?callback_url=https://openrouter.ai/auth/code",
        state: "st_code",
        mode: "code",
        expiresAt: Date.now() + 600_000,
      }),
      "POST /api/providers/openrouter/connect/finish": (body) => {
        const { code } = body as { code: string };
        if (code === "wrong-code") return apiError(400, "invalid_code", "That code wasn't accepted.");
        const saved = provider("prv_or_new", "openrouter", "OpenRouter");
        items.push(saved);
        return saved;
      },
      "POST /api/models/quick-setup": () => setupResult,
      "POST /api/providers/prv_or_new/test": () => ({ ok: true, code: "ok", message: "Connected.", latencyMs: 25 }),
    });
    const { client } = renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add provider" }));
    const d = within(await screen.findByRole("dialog", { name: "Add a model provider" }));
    await userEvent.click(d.getByRole("button", { name: "Connect with OpenRouter" }));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(server.writes()[0]).toEqual({ method: "POST", path: "/api/providers/openrouter/connect", body: {} });
    // Popup blocked -> link is shown, and the 10-minute lifetime is stated.
    expect(d.getByRole("link", { name: "Open OpenRouter" }).getAttribute("href")).toBe("https://openrouter.ai/auth?callback_url=https://openrouter.ai/auth/code");
    expect(d.getByText(/10 minutes/)).toBeTruthy();

    const codeField = d.getByLabelText("Paste the code OpenRouter shows you");
    await userEvent.type(codeField, "wrong-code");
    await userEvent.click(d.getByRole("button", { name: "Finish" }));
    expect((await d.findByRole("alert")).textContent).toContain("That code wasn't accepted.");

    await userEvent.clear(codeField);
    await userEvent.type(codeField, "good-secret-code");
    await userEvent.click(d.getByRole("button", { name: "Finish" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Recommended models for OpenRouter are set up.")).toBeTruthy();
    expect(await screen.findByText("Connection works")).toBeTruthy();
    // The one-time code must not sit in React Query caches or sessionStorage.
    expect(JSON.stringify(client.getMutationCache().getAll().map((m) => m.state.variables))).not.toContain("good-secret-code");
    expect(JSON.stringify(client.getQueryCache().getAll().map((q) => q.state.data))).not.toContain("good-secret-code");
    expect(sessionStorage.length).toBe(0);
  });

  it("says OpenRouter opened in a new tab when it did, and cuts that tab's link back to this page", async () => {
    setApiBaseUrl("https://api.other.example");
    const tab = { opener: window as unknown };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    mockApi({
      "GET /api/providers": () => ({ items: [] }),
      "POST /api/providers/openrouter/connect": () => ({ url: "https://openrouter.ai/auth?x=1", state: "st_tab", mode: "code", expiresAt: Date.now() + 600_000 }),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add provider" }));
    const d = within(await screen.findByRole("dialog", { name: "Add a model provider" }));
    await userEvent.click(d.getByRole("button", { name: "Connect with OpenRouter" }));
    expect(await d.findByText(/OpenRouter opened in a new tab/)).toBeTruthy();
    expect(d.queryByText(/blocked the new tab/)).toBeNull();
    // With the "noopener" feature a browser answers null even for a tab that opened.
    expect(open).toHaveBeenCalledWith("https://openrouter.ai/auth?x=1", "_blank");
    expect(tab.opener).toBeNull();
  });

  it("opens the system browser in desktop apps and passes providerId on Reconnect without quick setup", async () => {
    const openExternal = vi.fn(async () => {});
    (globalThis as { botyardDesktop?: unknown }).botyardDesktop = { openExternal };
    const existing = provider("prv_or", "openrouter", "OpenRouter");
    const server = mockApi({
      "GET /api/providers": () => ({ items: [existing] }),
      "POST /api/providers/openrouter/connect": () => ({
        url: "https://openrouter.ai/auth/code-flow",
        state: "st_reconn",
        mode: "code",
        expiresAt: Date.now() + 600_000,
      }),
      "POST /api/providers/openrouter/connect/finish": () => existing,
      "POST /api/providers/prv_or/test": () => ({ ok: true, code: "ok", message: "Connected." }),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog", { name: "Edit OpenRouter" }));
    await userEvent.click(d.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://openrouter.ai/auth/code-flow"));
    expect(server.writes()[0]).toEqual({ method: "POST", path: "/api/providers/openrouter/connect", body: { providerId: "prv_or" } });
    await userEvent.type(d.getByLabelText("Paste the code OpenRouter shows you"), "reconn-code");
    await userEvent.click(d.getByRole("button", { name: "Finish" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("OpenRouter reconnected.")).toBeTruthy();
    expect(server.writes().some((w) => w.path === "/api/models/quick-setup")).toBe(false);
  });

  it("strips state and code from the address bar immediately and sends finish once in StrictMode", async () => {
    const items: PublicProvider[] = [];
    rememberConnectIntent("st_strict", { mode: "new", setUpModels: true });
    let finishCalls = 0;
    const server = mockApi({
      "GET /api/providers": () => ({ items }),
      "POST /api/providers/openrouter/connect/finish": (body) => {
        finishCalls += 1;
        const saved = provider("prv_or_strict", "openrouter", "OpenRouter");
        items.push(saved);
        return { ...saved, _received: body };
      },
      "POST /api/models/quick-setup": () => setupResult,
      "POST /api/providers/prv_or_strict/test": () => ({ ok: true, code: "ok", message: "Connected." }),
    });
    const { router } = renderWithProviders(
      <StrictMode>
        <ProvidersSection />
      </StrictMode>,
      undefined,
      { path: "/models/providers?state=st_strict&code=one-time-code" },
    );
    await waitFor(() => expect(router.state.location.href).toBe("/models/providers"));
    expect(await screen.findByText("OpenRouter added.")).toBeTruthy();
    expect(await screen.findByText("Recommended models for OpenRouter are set up.")).toBeTruthy();
    expect(await screen.findByText("Connection works")).toBeTruthy();
    expect(finishCalls).toBe(1);
    expect(server.writes().filter((w) => w.path === "/api/providers/openrouter/connect/finish")).toEqual([
      { method: "POST", path: "/api/providers/openrouter/connect/finish", body: { state: "st_strict", code: "one-time-code" } },
    ]);
    clearPendingFinish("st_strict");
  });

  it("does not run quick setup on a redirect reconnect or when sessionStorage intent is missing", async () => {
    const existing = provider("prv_or", "openrouter", "OpenRouter");
    rememberConnectIntent("st_rc", { mode: "reconnect", setUpModels: true, providerId: "prv_or" });
    const server = mockApi({
      "GET /api/providers": () => ({ items: [existing] }),
      "POST /api/providers/openrouter/connect/finish": () => existing,
      "POST /api/providers/prv_or/test": () => ({ ok: true, code: "ok", message: "Connected." }),
    });
    const { router } = renderWithProviders(<ProvidersSection />, undefined, { path: "/models/providers?state=st_rc&code=c1" });
    expect(await screen.findByText("OpenRouter reconnected.")).toBeTruthy();
    expect(await screen.findByText("Connection works")).toBeTruthy();
    expect(server.writes().some((w) => w.path === "/api/models/quick-setup")).toBe(false);
    clearPendingFinish("st_rc");

    // Missing sessionStorage intent also skips quick setup.
    await router.navigate({ href: "/models/providers?state=st_missing&code=c2" });
    expect(await screen.findByText("OpenRouter added.")).toBeTruthy();
    expect(server.writes().some((w) => w.path === "/api/models/quick-setup")).toBe(false);
    clearPendingFinish("st_missing");
  });

  it("reports a cancelled redirect sign-in when state is returned without a code, and offers Try again on error", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [] }),
      "POST /api/providers/openrouter/connect/finish": () => apiError(400, "expired", "This sign-in link has expired."),
    });
    const { router } = renderWithProviders(<ProvidersSection />, undefined, { path: "/models/providers?state=st_cancel" });
    await waitFor(() => expect(router.state.location.href).toBe("/models/providers"));
    expect(await screen.findByText("OpenRouter sign-in was cancelled.")).toBeTruthy();

    await router.navigate({ href: "/models/providers?state=st_err&code=bad" });
    expect((await screen.findByRole("alert")).textContent).toContain("This sign-in link has expired.");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("dialog", { name: "Add a model provider" })).toBeTruthy();
    clearPendingFinish("st_err");
  });
});

describe("workspace-wide OpenRouter privacy", () => {
  it("preserves other routing fields on privacy change, sends null when nothing is left, and shows pills on the card", async () => {
    const rich: PublicProvider = {
      ...provider("prv_or", "openrouter", "OpenRouter"),
      openrouter: { sort: "price", ignore: ["slow-host"], zdr: true },
    };
    // Pure form check: toggling privacy keeps other routing fields intact.
    const draft = providerToDraft(rich);
    expect(draft.zdr).toBe(true);
    expect(draft.denyDataCollection).toBe(false);
    expect(toProviderPatch(rich, { ...draft, zdr: false, denyDataCollection: true }).openrouter).toEqual({
      sort: "price",
      ignore: ["slow-host"],
      dataCollection: "deny",
    });

    const onlyPrivacy: PublicProvider = {
      ...provider("prv_priv", "openrouter", "Private Router"),
      openrouter: { zdr: true, dataCollection: "deny" },
    };
    expect(toProviderPatch(onlyPrivacy, { ...providerToDraft(onlyPrivacy), zdr: false, denyDataCollection: false }).openrouter).toBeNull();

    let current = onlyPrivacy;
    const server = mockApi({
      "GET /api/providers": () => ({ items: [current] }),
      "PATCH /api/providers/prv_priv": (body) => {
        const b = body as { openrouter?: PublicProvider["openrouter"] | null };
        current = { ...current, ...(b.openrouter === null ? { openrouter: undefined } : b.openrouter ? { openrouter: b.openrouter } : {}) };
        return current;
      },
    });
    renderWithProviders(<ProvidersSection />);
    expect(await screen.findByText("Zero data retention")).toBeTruthy();
    expect(screen.getByText("No data collection")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog", { name: "Edit Private Router" }));
    expect(d.getByText(/apply to every bot/i)).toBeTruthy();
    await userEvent.click(d.getByRole("checkbox", { name: "Only providers that don't keep our data" }));
    await userEvent.click(d.getByRole("checkbox", { name: "Don't let providers store or train on our prompts" }));
    await userEvent.click(d.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(server.writes()[0]?.body).toMatchObject({ openrouter: null }));
  });
});
