import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicProvider, SettingsView, StorageDriverView } from "@botyard/core";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { emptyProviderDraft, providerToDraft, toProviderInput, toProviderPatch, validateProvider } from "./providerForm.ts";
import { ProvidersSection } from "./ProvidersSection.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import { groupByCloud } from "./StorageSection.tsx";

afterEach(resetFetch);

const or: PublicProvider = {
  id: "prv_or",
  name: "OpenRouter",
  kind: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  headers: { "HTTP-Referer": "https://botyard.local" },
  hasApiKey: true,
  createdAt: 0,
  updatedAt: 0,
};
const demo: PublicProvider = { id: "prv_demo", name: "Built-in demo model", kind: "mock", headers: {}, hasApiKey: false, createdAt: 0, updatedAt: 0 };

const driver = (driver: string, cloud: StorageDriverView["cloud"], kind: StorageDriverView["kind"], env: StorageDriverView["env"], active = false): StorageDriverView => ({
  driver,
  label: driver,
  cloud,
  kind,
  active,
  env,
});
const region = { name: "AWS_REGION", required: false, description: "Region.", set: true };
const settings: SettingsView = {
  version: "0.0.1",
  publicUrl: "https://botyard.example.com",
  auth: { tokenRequired: true },
  storage: {
    documents: "dynamodb",
    objects: "s3",
    drivers: [
      driver("memory", "local", "documents", []),
      driver("dynamodb", "aws", "documents", [{ name: "BOTYARD_DYNAMODB_TABLE", required: true, description: "Table.", set: false }, region], true),
      driver("s3", "aws", "objects", [{ name: "BOTYARD_S3_BUCKET", required: true, description: "Bucket.", set: true }, region], true),
      driver("cosmos", "azure", "documents", [{ name: "BOTYARD_COSMOS_KEY", required: false, secret: true, description: "Key.", set: true }]),
    ],
  },
};

describe("provider form", () => {
  it("only renames the demo provider and sends key changes explicitly", () => {
    const d = providerToDraft(demo);
    d.name = "Demo";
    expect(toProviderPatch(demo, d)).toEqual({ name: "Demo" });
    const o = providerToDraft(or);
    expect(o.baseUrl).toBe("");
    expect(toProviderPatch(or, o)).toEqual({ name: "OpenRouter", kind: "openrouter", headers: { "HTTP-Referer": "https://botyard.local" }, baseUrl: "https://openrouter.ai/api/v1" });
    expect(toProviderPatch(or, { ...o, keyAction: "remove" }).apiKey).toBeNull();
    expect(toProviderPatch(or, { ...o, keyAction: "replace", apiKey: " sk-new " }).apiKey).toBe("sk-new");
  });

  it("needs no base URL for OpenAI or Anthropic and sends each one's own address", () => {
    const openai = { ...emptyProviderDraft(), name: "OpenAI", kind: "openai" as const, apiKey: "sk-new" };
    expect(validateProvider(openai)).toEqual({});
    expect(toProviderInput(openai)).toEqual({ name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", headers: {}, apiKey: "sk-new" });
    // Switching an OpenRouter provider to Anthropic must not keep pointing at OpenRouter.
    const switched = { ...providerToDraft(or), kind: "anthropic" as const };
    expect(toProviderPatch(or, switched)).toMatchObject({ kind: "anthropic", baseUrl: "https://api.anthropic.com/v1" });
    const saved = { ...or, kind: "anthropic" as const, baseUrl: "https://api.anthropic.com/v1" };
    expect(providerToDraft(saved).baseUrl).toBe("");

    const google = { ...emptyProviderDraft(), name: "Google Gemini", kind: "google" as const, apiKey: "AIza-test" };
    expect(validateProvider(google)).toEqual({});
    expect(toProviderInput(google)).toEqual({
      name: "Google Gemini",
      kind: "google",
      baseUrl: "https://generativelanguage.googleapis.com",
      headers: {},
      apiKey: "AIza-test",
    });

    const xai = { ...emptyProviderDraft(), name: "xAI Grok", kind: "xai" as const, apiKey: "xai-test" };
    expect(validateProvider(xai)).toEqual({});
    expect(toProviderInput(xai)).toEqual({
      name: "xAI Grok",
      kind: "xai",
      baseUrl: "https://api.x.ai/v1",
      headers: {},
      apiKey: "xai-test",
    });
  });

  it("validates base URLs and headers", () => {
    const d = { ...providerToDraft(or), kind: "openai-compatible" as const };
    expect(validateProvider(d).baseUrl).toMatch(/base URL/);
    expect(validateProvider({ ...d, baseUrl: "http://user:pw@host/v1" }).baseUrl).toMatch(/credentials/);
    expect(validateProvider({ ...d, baseUrl: "ftp://host" }).baseUrl).toMatch(/http/);
    expect(validateProvider({ ...d, baseUrl: "http://h/v1", headers: [{ key: "a", name: "Authorization", value: "x" }] }).headers).toMatch(/API key field/);
    expect(validateProvider({ ...d, baseUrl: "http://h/v1" })).toEqual({});
  });
});

describe("provider key validation", () => {
  const named = (kind: PublicProvider["kind"]) => ({ ...emptyProviderDraft(), name: "P", kind });

  it("requires a key when adding a vendor that refuses requests without one", () => {
    for (const kind of ["openrouter", "openai", "anthropic", "google", "xai"] as const) {
      expect(validateProvider(named(kind)).apiKey).toMatch(/API key/);
      expect(validateProvider({ ...named(kind), apiKey: "   " }).apiKey).toMatch(/API key/);
      expect(validateProvider({ ...named(kind), apiKey: "sk-real" })).toEqual({});
    }
    expect(validateProvider(named("anthropic")).apiKey).toBe("Enter your Anthropic API key. Anthropic refuses requests without one.");
    // A self-hosted server may need no key.
    expect(validateProvider({ ...named("openai-compatible"), baseUrl: "http://h/v1" })).toEqual({});
  });

  it("keeps a saved key on edit without asking for it again", () => {
    expect(validateProvider(providerToDraft(or), or)).toEqual({});
    // Replace pressed and left empty: the saved key stays, so nothing is missing.
    expect(validateProvider({ ...providerToDraft(or), keyAction: "replace", apiKey: "" }, or)).toEqual({});
    expect(validateProvider({ ...providerToDraft(or), keyAction: "remove" }, or)).toEqual({});
  });

  it("asks for a key when editing a vendor provider that has none, and sends what is typed", () => {
    const keyless = { ...or, hasApiKey: false };
    const draft = providerToDraft(keyless);
    expect(validateProvider(draft, keyless).apiKey).toMatch(/API key/);
    expect(toProviderPatch(keyless, { ...draft, apiKey: "sk-or-new" }).apiKey).toBe("sk-or-new");
  });
});

describe("ProvidersSection", () => {
  it("keeps a dirty provider draft through cancel and route changes until discarded", async () => {
    mockApi({ "GET /api/providers": () => ({ items: [or] }) });
    const { router } = renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const editor = within(screen.getByRole("dialog", { name: "Edit OpenRouter" }));
    await userEvent.type(editor.getByLabelText("Name"), " test");
    await userEvent.click(editor.getByRole("button", { name: "Cancel" }));
    await userEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(editor.getByDisplayValue("OpenRouter test")).toBeTruthy();
    void router.navigate({ to: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(router.state.location.pathname).toBe("/");
    await userEvent.click(editor.getByRole("button", { name: "Close" }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("adds a provider with a write-only key and extra headers", async () => {
    const server = mockApi({
      "GET /api/providers": () => ({ items: [demo] }),
      "POST /api/providers": (body) => ({ ...(body as object), id: "prv_new", headers: {}, hasApiKey: true, createdAt: 0, updatedAt: 0 }),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add provider" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a model provider" });
    const d = within(dialog);
    await userEvent.click(d.getByRole("radio", { name: /OpenAI-compatible/ }));
    await userEvent.type(d.getByRole("textbox", { name: "Name" }), "vLLM");
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    expect(d.getByText(/Enter the server's base URL/)).toBeTruthy();
    expect(server.writes()).toEqual([]);

    await userEvent.type(d.getByRole("textbox", { name: "Base URL" }), "http://10.0.4.12:8000/v1");
    await userEvent.type(d.getByLabelText("API key"), "sk-secret");
    await userEvent.click(d.getByRole("button", { name: "Add header" }));
    await userEvent.type(d.getByRole("textbox", { name: "Header 1 name" }), "X-Tenant");
    await userEvent.type(d.getByRole("textbox", { name: "Header 1 value" }), "harbor");
    await userEvent.click(d.getByRole("button", { name: "Add provider" }));
    await waitFor(() =>
      expect(server.writes()).toEqual([
        {
          method: "POST",
          path: "/api/providers",
          body: { name: "vLLM", kind: "openai-compatible", baseUrl: "http://10.0.4.12:8000/v1", headers: { "X-Tenant": "harbor" }, apiKey: "sk-secret" },
        },
      ]),
    );
  });

  it("shows a saved key without its value and can remove it", async () => {
    const server = mockApi({ "GET /api/providers": () => ({ items: [or] }), "PATCH /api/providers/prv_or": (b) => ({ ...or, ...(b as object), hasApiKey: false }) });
    renderWithProviders(<ProvidersSection />);
    expect(await screen.findByText("Key saved")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog", { name: "Edit OpenRouter" }));
    expect(d.queryByDisplayValue(/sk-/)).toBeNull();
    await userEvent.click(d.getByRole("button", { name: "Remove key" }));
    expect(d.getByText("Will be removed on save")).toBeTruthy();
    await userEvent.click(d.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(server.writes()[0]?.body).toMatchObject({ apiKey: null }));
  });

  it("lets the demo provider be renamed only", async () => {
    mockApi({ "GET /api/providers": () => ({ items: [demo] }) });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    expect(d.getByText(/Only its name can be changed/)).toBeTruthy();
    expect(d.queryByRole("textbox", { name: /Base URL/ })).toBeNull();
    expect(d.queryByText("Extra headers")).toBeNull();
  });

  it("tests the connection and explains a refused delete", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [or] }),
      "POST /api/providers/prv_or/test": () => ({ ok: false, message: "Provider returned HTTP 401 (Unauthorized).", latencyMs: 84 }),
      "DELETE /api/providers/prv_or": () => apiError(409, "conflict", "Provider is used by Atlas, Juno."),
    });
    renderWithProviders(<ProvidersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Connection failed");
    expect(status.textContent).toContain("Provider returned HTTP 401 (Unauthorized).");
    expect(status.textContent).toContain("84 ms");

    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    const d = within(await screen.findByRole("dialog", { name: "Delete OpenRouter?" }));
    await userEvent.click(d.getByRole("button", { name: "Delete provider" }));
    const alert = await d.findByRole("alert");
    expect(alert.textContent).toContain("OpenRouter is still in use.");
    expect(alert.textContent).toContain("Provider is used by Atlas, Juno.");
    expect(d.queryByRole("button", { name: "Delete provider" })).toBeNull();
  });
});

describe("storage", () => {
  it("groups drivers by cloud and lists shared variables once", () => {
    const aws = groupByCloud(settings.storage.drivers).find((g) => g.cloud === "aws")!;
    expect(aws.active).toBe(true);
    expect(aws.env.map((v) => v.name)).toEqual(["BOTYARD_DYNAMODB_TABLE", "AWS_REGION", "BOTYARD_S3_BUCKET"]);
    expect(groupByCloud(settings.storage.drivers).map((g) => g.title)).toEqual(["Local", "AWS", "Google Cloud", "Azure"]);
  });

  it("renders workspace settings: storage, server facts, users, without stale banner or device/account sections", async () => {
    mockApi({
      "GET /api/settings": () => settings,
      "GET /api/users": () => ({ items: [] }),
      "POST /api/settings/storage/test": () => ({
        documents: { ok: true, message: "Reachable and writable", latencyMs: 12 },
        objects: { ok: false, message: "Access denied", latencyMs: 40 },
      }),
    });
    renderWithProviders(<SettingsPage />);
    const nav = await screen.findByRole("complementary", { name: "Settings sections" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Setup", "Storage", "Server", "Users"]);

    const aws = await screen.findByLabelText("AWS environment variables");
    expect(within(aws).getByText("BOTYARD_DYNAMODB_TABLE").parentElement!.textContent).toContain("not set");
    expect(within(aws).getByText("BOTYARD_S3_BUCKET").parentElement!.textContent).not.toContain("not set");
    expect(screen.getByText(/not from this screen/)).toBeTruthy();
    expect(screen.getByText("Set")).toBeTruthy();
    expect(screen.getByText("https://botyard.example.com")).toBeTruthy();

    // Stale migration banner, Account and This device no longer live on SettingsPage.
    expect(screen.queryByRole("link", { name: "Models → Providers" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add provider" })).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "Theme" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "Hide bot activity in chats" })).toBeNull();

    await userEvent.click(within(screen.getByRole("region", { name: "Storage backend" })).getByRole("button", { name: "Test connection" }));
    const result = await screen.findByRole("status");
    expect(result.textContent).toContain("Connection failed");
    expect(result.textContent).toContain("Access denied");
    expect(result.textContent).toContain("40 ms");
  });

  it("redirects members visiting /settings to /account without requesting admin data", async () => {
    const api = mockApi({});
    const { router } = renderWithProviders(<SettingsPage />, undefined, { viewer: testMember, path: "/settings" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/account"));
    expect(api.calls).toEqual([]);
  });
});
