import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelPolicy, ModelProfile, PublicProvider } from "@botyard/core";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { mockApi, resetFetch } from "../bots/testApi.ts";
import { policy, profile } from "../models/testkit.ts";
import { chatIsAssigned, FirstChat } from "./FirstChat.tsx";

afterEach(resetFetch);

const demoProvider: PublicProvider = { id: "prv_demo", name: "Demo", kind: "mock", headers: {}, hasApiKey: false, createdAt: 0, updatedAt: 0 };
const openai: PublicProvider = { id: "prv_oai", name: "My endpoint", kind: "openai-compatible", baseUrl: "http://llm", headers: {}, hasApiKey: true, createdAt: 0, updatedAt: 0 };
const demoProfile = profile("mpf_demo", "Built-in demo model", { provider: "prv_demo", model: "demo", tier: "small" });
// What the server seeds on first start, when only the demo provider exists: a default policy with no tasks.
const standard = policy("mpl_std", "Standard", { isDefault: true, tasks: {} });

function server(state: { providers: PublicProvider[]; profiles: ModelProfile[]; policies: ModelPolicy[] }) {
  return mockApi({
    "GET /api/providers": () => ({ items: state.providers }),
    "GET /api/models/profiles": () => ({ items: state.profiles }),
    "GET /api/models/policies": () => ({ items: state.policies }),
    "GET /api/providers/prv_oai/models": () => ({ items: [{ id: "llama-4", name: "Llama 4", contextLength: 64_000 }, { id: "qwen-4" }] }),
    "POST /api/models/profiles": (body) => {
      const created = { ...profile("mpf_new", "x"), ...(body as object), id: "mpf_new" } as ModelProfile;
      state.profiles = [...state.profiles, created];
      return created;
    },
    "PATCH /api/models/policies/mpl_std": (body) => {
      const next = { ...state.policies[0]!, ...(body as object) } as ModelPolicy;
      state.policies = [next];
      return next;
    },
    "POST /api/models/policies": (body) => {
      const next = { ...policy("mpl_new", "Standard"), ...(body as object), isDefault: true } as ModelPolicy;
      state.policies = [next];
      return next;
    },
  });
}

const createButton = () => screen.getByRole("button", { name: "Create your first bot" }) as HTMLButtonElement;

describe("chatIsAssigned", () => {
  const real = profile("mpf_real", "Real", { provider: "prv_oai" });
  it("needs an enabled profile on a real provider in the chat route", () => {
    const providers = [demoProvider, openai];
    expect(chatIsAssigned(standard, [demoProfile, real], providers)).toBe(false);
    expect(chatIsAssigned(undefined, [real], providers)).toBe(false);
    const onlyDemo = policy("p", "P", { tasks: { chat: { simple: [], standard: ["mpf_demo"], complex: [] } } });
    expect(chatIsAssigned(onlyDemo, [demoProfile], providers)).toBe(false);
    const withReal = policy("p", "P", { tasks: { chat: { simple: [], standard: ["mpf_real"], complex: [] } } });
    expect(chatIsAssigned(withReal, [real], providers)).toBe(true);
    expect(chatIsAssigned(withReal, [{ ...real, enabled: false }], providers)).toBe(false);
    expect(chatIsAssigned(withReal, [real], [demoProvider])).toBe(false);
  });

  it("follows the server: a task's own route wins, and light tasks read only the standard tier", () => {
    const providers = [demoProvider, openai];
    const off = profile("mpf_off", "Off", { provider: "prv_oai", enabled: false });
    const brokenTools = policy("p", "P", { tasks: { chat: { simple: [], standard: ["mpf_real"], complex: [] }, "tool-use": { simple: ["mpf_off"], standard: [], complex: [] } } });
    expect(chatIsAssigned(brokenTools, [real, off], providers)).toBe(false);
    const noStandard = policy("p", "P", { tasks: { chat: { simple: ["mpf_real"], standard: [], complex: [] } } });
    expect(chatIsAssigned(noStandard, [real], providers)).toBe(false);
  });
});

describe("FirstChat", () => {
  it("repairs a broken tool-use route with the chosen model and names an unnamed model by its id", async () => {
    const off = profile("mpf_off", "Off", { provider: "prv_oai", enabled: false });
    const broken = { ...standard, tasks: { "tool-use": { simple: [], standard: ["mpf_off"], complex: [] } } };
    const api = mockApi({
      "GET /api/providers": () => ({ items: [openai] }),
      "GET /api/models/profiles": () => ({ items: [off] }),
      "GET /api/models/policies": () => ({ items: [broken] }),
      "GET /api/providers/prv_oai/models": () => ({ items: [{ id: "mini", name: "", contextLength: 32_000.5 }] }),
      "POST /api/models/profiles": (body) => ({ ...profile("mpf_new", "x"), ...(body as object), id: "mpf_new" }),
      "PATCH /api/models/policies/mpl_std": (body) => ({ ...broken, ...(body as object) }),
    });
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    const select = await screen.findByRole("combobox", { name: "Chat model" });
    await within(select).findByRole("option", { name: "mini (My endpoint)" });
    await userEvent.click(screen.getByRole("button", { name: "Use for chat" }));
    const all = ["mpf_new"];
    await waitFor(() => expect(api.writes()).toEqual([
      { method: "POST", path: "/api/models/profiles", body: { label: "mini", provider: "prv_oai", model: "mini", tier: "medium", contextTokens: 32_000 } },
      { method: "PATCH", path: "/api/models/policies/mpl_std", body: { tasks: {
        "tool-use": { simple: all, standard: ["mpf_new", "mpf_off"], complex: all },
        chat: { simple: all, standard: all, complex: all },
      } } },
    ]));
  });

  it("lets an admin with only the demo provider create a bot", async () => {
    server({ providers: [demoProvider], profiles: [demoProfile], policies: [standard] });
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    expect(await screen.findByRole("link", { name: "Add a model provider" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("preset demo replies");
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(screen.queryByRole("combobox", { name: "Chat model" })).toBeNull();
  });

  it("does not report the checklist complete while the default policy has no chat model, and assigns one", async () => {
    const state = { providers: [demoProvider, openai], profiles: [demoProfile], policies: [standard] };
    const api = server(state);
    const onCreate = vi.fn();
    renderWithProviders(<FirstChat onCreate={onCreate} />);
    expect(await screen.findByRole("link", { name: "Model provider connected" })).toBeTruthy();
    const select = await screen.findByRole("combobox", { name: "Chat model" });
    expect(await within(select).findByRole("option", { name: "Llama 4 (My endpoint)" })).toBeTruthy();
    expect(createButton().disabled).toBe(true);
    expect(screen.getByText(/Choose a chat model first/)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Use for chat" }));
    expect(await screen.findByText("Chat model chosen")).toBeTruthy();
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(api.writes()).toEqual([
      { method: "POST", path: "/api/models/profiles", body: { label: "Llama 4", provider: "prv_oai", model: "llama-4", tier: "medium", contextTokens: 64_000 } },
      { method: "PATCH", path: "/api/models/policies/mpl_std", body: { tasks: { chat: { simple: ["mpf_new"], standard: ["mpf_new"], complex: ["mpf_new"] } } } },
    ]);
    await userEvent.click(createButton());
    expect(onCreate).toHaveBeenCalled();
  });

  it("reuses an existing real profile instead of creating another", async () => {
    const seeded = profile("mpf_or", "OpenRouter", { provider: "prv_oai", model: "openrouter/auto" });
    const state = { providers: [demoProvider, openai], profiles: [demoProfile, seeded], policies: [standard] };
    const api = server(state);
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    const select = await screen.findByRole("combobox", { name: "Chat model" });
    await userEvent.selectOptions(select, "profile:mpf_or");
    await userEvent.click(screen.getByRole("button", { name: "Use for chat" }));
    expect(await screen.findByText("Chat model chosen")).toBeTruthy();
    expect(api.writes()).toEqual([
      { method: "PATCH", path: "/api/models/policies/mpl_std", body: { tasks: { chat: { simple: ["mpf_or"], standard: ["mpf_or"], complex: ["mpf_or"] } } } },
    ]);
  });

  it("creates a default policy when there is none", async () => {
    const state = { providers: [openai], profiles: [] as ModelProfile[], policies: [] as ModelPolicy[] };
    const api = server(state);
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    const select = await screen.findByRole("combobox", { name: "Chat model" });
    await within(select).findByRole("option", { name: "qwen-4 (My endpoint)" });
    await userEvent.selectOptions(select, "model:prv_oai:qwen-4");
    await userEvent.click(screen.getByRole("button", { name: "Use for chat" }));
    expect(await screen.findByText("Chat model chosen")).toBeTruthy();
    expect(api.writes().map((w) => `${w.method} ${w.path}`)).toEqual(["POST /api/models/profiles", "POST /api/models/policies"]);
    expect(api.writes()[1]!.body).toEqual({ name: "Standard", tasks: { chat: { simple: ["mpf_new"], standard: ["mpf_new"], complex: ["mpf_new"] } } });
  });

  it("shows an already working configuration as done", async () => {
    const real = profile("mpf_real", "Real", { provider: "prv_oai" });
    const ready = { ...standard, tasks: { chat: { simple: [], standard: ["mpf_real"], complex: [] } } };
    const api = server({ providers: [demoProvider, openai], profiles: [real], policies: [ready] });
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    expect(await screen.findByText("Chat model chosen")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Standard" }).getAttribute("href")).toBe("/models/policies/mpl_std");
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(screen.queryByRole("combobox", { name: "Chat model" })).toBeNull();
    expect(api.writes()).toEqual([]);
  });

  it("offers the provider's recommended models in one click, next to the manual picker", async () => {
    const claude: PublicProvider = { id: "prv_claude", name: "Anthropic", kind: "anthropic", headers: {}, hasApiKey: true, createdAt: 0, updatedAt: 0 };
    const state = { providers: [demoProvider, claude], profiles: [demoProfile], policies: [standard] };
    const ids = { fast: "mpf_h", standard: "mpf_s", complex: "mpf_o" };
    const api = mockApi({
      "GET /api/providers": () => ({ items: state.providers }),
      "GET /api/models/profiles": () => ({ items: state.profiles }),
      "GET /api/models/policies": () => ({ items: state.policies }),
      "GET /api/providers/prv_claude/models": () => ({ items: [{ id: "claude-haiku-5-5" }] }),
      "POST /api/models/quick-setup": () => {
        state.profiles = [demoProfile, ...Object.values(ids).map((id) => profile(id, id, { provider: "prv_claude" }))];
        const chat = { simple: [ids.fast], standard: [ids.standard], complex: [ids.complex] };
        state.policies = [{ ...standard, tasks: { chat, "tool-use": chat, unattended: chat } }];
        return { profiles: state.profiles.slice(1), policy: state.policies[0] };
      },
    });
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    expect(await screen.findByText(/From Anthropic: Claude Haiku 5\.5 for quick work, Claude Sonnet 5\.5 for everyday chat, Claude Opus 5\.5 for hard problems\./)).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Chat model" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Use recommended models" }));
    expect(await screen.findByText("Chat model chosen")).toBeTruthy();
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/models/quick-setup", body: { providerId: "prv_claude", policyId: "mpl_std" } }]);
  });

  it("keeps Snap review profiles and discovered Snap models out of the chat picker", async () => {
    const subq: PublicProvider = { ...openai, id: "prv_subq", kind: "subq", name: "SubQ" };
    mockApi({
      "GET /api/providers": () => ({ items: [subq] }),
      "GET /api/models/profiles": () => ({ items: [profile("mpf_snap", "Snap", { provider: subq.id, model: "subq-snap-1.3" })] }),
      "GET /api/models/policies": () => ({ items: [standard] }),
      "GET /api/providers/prv_subq/models": () => ({ items: [{ id: "subq-snap-latest" }, { id: "subq-savant-1.5" }] }),
    });
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    expect(await screen.findByRole("option", { name: /subq-savant-1.5/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /snap/i })).toBeNull();
  });

  it("does not offer recommended models for an OpenAI-compatible server", async () => {
    server({ providers: [demoProvider, openai], profiles: [demoProfile], policies: [standard] });
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    expect(await screen.findByRole("combobox", { name: "Chat model" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use recommended models" })).toBeNull();
  });

  it("offers manual setup when a connected provider returns no models", async () => {
    mockApi({
      "GET /api/providers": () => ({ items: [openai] }),
      "GET /api/models/profiles": () => ({ items: [] }),
      "GET /api/models/policies": () => ({ items: [standard] }),
      "GET /api/providers/prv_oai/models": () => ({ items: [] }),
    });
    renderWithProviders(<FirstChat onCreate={() => {}} />);
    const manual = await screen.findByRole("link", { name: "Add a model manually" });
    expect(manual.getAttribute("href")).toBe("/models/profiles");
    expect(createButton().disabled).toBe(true);
  });

  it("asks a member for nothing admin-only", async () => {
    const api = server({ providers: [], profiles: [], policies: [] });
    renderWithProviders(<FirstChat onCreate={() => {}} />, undefined, { viewer: testMember });
    expect(((await screen.findByRole("button", { name: "Create your first bot" })) as HTMLButtonElement).disabled).toBe(false);
    expect(api.calls).toEqual([]);
  });
});

it("keeps bot creation open when the checklist cannot load", async () => {
  mockApi({ "GET /api/providers": () => ({ items: [openai] }) });
  renderWithProviders(<FirstChat onCreate={() => {}} />);
  await waitFor(() => expect(createButton().disabled).toBe(false));
});

it("retries just the failed provider check without blocking bot creation", async () => {
  let attempts = 0;
  const profiles = vi.fn(() => ({ items: [demoProfile] }));
  mockApi({
    "GET /api/providers": () => ++attempts === 1
      ? Response.json({ error: { code: "unavailable", message: "Try later." } }, { status: 503 })
      : { items: [demoProvider] },
    "GET /api/models/profiles": profiles,
    "GET /api/models/policies": () => ({ items: [standard] }),
  });
  renderWithProviders(<FirstChat onCreate={() => {}} />);
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(createButton().disabled).toBe(false);
  await userEvent.click(retry);
  expect(await screen.findByText(/preset demo replies/)).toBeTruthy();
  expect(profiles).toHaveBeenCalledTimes(1);
});
