import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, PublicProvider } from "@botyard/core";
import { renderWithProviders } from "../../test/render.tsx";
import { BotEditor } from "./BotEditor.tsx";
import { apiError, mockApi, resetFetch } from "./testApi.ts";

const provider = (id: string, kind: PublicProvider["kind"], name: string): PublicProvider => ({ id, name, kind, headers: {}, hasApiKey: kind === "openrouter", createdAt: 0, updatedAt: 0 });
const providers = [provider("prv_or", "openrouter", "OpenRouter"), provider("prv_vllm", "openai-compatible", "vLLM"), provider("prv_demo", "mock", "Demo")];

const atlas: Bot = {
  id: "bot_atlas",
  name: "Atlas",
  role: "Research",
  instructions: "",
  color: "#3867C8",
  glyph: "circle",
  routing: {
    primary: { provider: "prv_or", model: "anthropic/claude-sonnet-5.5" },
    fallbacks: [
      { provider: "prv_vllm", model: "meta/llama-4-70b" },
      { provider: "prv_demo", model: "demo" },
    ],
  },
  computer: { enabled: true, autoStart: false, memoryMiB: 256, distro: "alpine", network: true },
  canMessage: "all",
  requireApprovalFor: [],
  createdAt: 1,
  updatedAt: 2,
};
const juno: Bot = { ...atlas, id: "bot_juno", name: "Juno", glyph: "triangle", color: "#16856B" };

afterEach(resetFetch);

function renderEditor(bot: Bot | null = atlas) {
  return renderWithProviders(<BotEditor bot={bot ?? undefined} providers={providers} bots={[atlas, juno]} />);
}

describe("BotEditor", () => {
  it("saves only the changed fields", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as object), updatedAt: 3 }) });
    renderEditor();
    const save = await screen.findByRole("button", { name: "Save" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    const name = screen.getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Atlas Prime");
    expect(screen.getAllByText("Unsaved changes").length).toBeGreaterThan(0);
    await userEvent.click(save);
    await waitFor(() => expect(server.writes()).toEqual([{ method: "PATCH", path: "/api/bots/bot_atlas", body: { name: "Atlas Prime" } }]));
    expect(await screen.findByText("Saved.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a server rejection next to the field it is about", async () => {
    mockApi({ "PATCH /api/bots/bot_atlas": () => apiError(409, "conflict", "A bot named Juno already exists.") });
    renderEditor();
    const name = await screen.findByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Juno");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't save. A bot named Juno already exists.");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(name.getAttribute("aria-describedby")!)!.textContent).toBe("A bot named Juno already exists.");
  });

  it("blocks saving with client-side problems and points at them", async () => {
    const server = mockApi({});
    renderEditor();
    const model = await screen.findByRole("combobox", { name: "Primary model" });
    await userEvent.clear(model);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Check the highlighted field");
    expect(screen.getByText("Enter the primary model slug.")).toBeTruthy();
    expect(server.writes()).toEqual([]);
  });

  it("reorders, adds and removes fallbacks with buttons and the keyboard", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as object), updatedAt: 3 }) });
    renderEditor();
    await userEvent.click(await screen.findByRole("button", { name: "Move fallback 2 up" }));
    const models = () => screen.getAllByRole("combobox", { name: /^Fallback \d model$/ }).map((el) => (el as HTMLInputElement).value);
    expect(models()).toEqual(["demo", "meta/llama-4-70b"]);
    // Focus follows the moved row, so a second press keeps moving the same item.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Move fallback 1 down");

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Fallback 1 model" }), { key: "ArrowDown", altKey: true });
    expect(models()).toEqual(["meta/llama-4-70b", "demo"]);
    expect(screen.getByText("demo moved to position 2 of 2.")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Add fallback" }));
    expect(models()).toEqual(["meta/llama-4-70b", "demo", "demo"]);
    await userEvent.click(screen.getByRole("button", { name: "Remove fallback 2" }));
    // Back to the stored order: nothing to save.
    expect(models()).toEqual(["meta/llama-4-70b", "demo"]);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Move fallback 1 down" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    expect(server.writes()[0]!.body).toEqual({
      routing: {
        primary: atlas.routing.primary,
        fallbacks: [
          { provider: "prv_demo", model: "demo" },
          { provider: "prv_vllm", model: "meta/llama-4-70b" },
        ],
      },
    });
  });

  it("offers OpenRouter routing only when a model goes through OpenRouter", async () => {
    mockApi({});
    renderEditor();
    expect(await screen.findByText("Advanced: OpenRouter provider routing")).toBeTruthy();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Provider" }), "prv_vllm");
    expect(screen.queryByText("Advanced: OpenRouter provider routing")).toBeNull();
  });

  it("suggests models from the provider and still accepts free text", async () => {
    mockApi({ "GET /api/providers/prv_or/models": () => ({ items: [{ id: "openai/gpt-6-mini", name: "GPT-6 mini" }, { id: "anthropic/claude-haiku-5.5" }] }) });
    renderEditor();
    const model = await screen.findByRole("combobox", { name: "Primary model" });
    await userEvent.clear(model);
    await userEvent.type(model, "haiku");
    const list = await screen.findByRole("listbox", { name: "Models" });
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["anthropic/claude-haiku-5.5"]);
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect((model as HTMLInputElement).value).toBe("anthropic/claude-haiku-5.5");
    await userEvent.clear(model);
    await userEvent.type(model, "my/private-model");
    expect(await screen.findByText(/will be used as is/)).toBeTruthy();
  });

  it("creates a new bot", async () => {
    const server = mockApi({ "POST /api/bots": (body) => ({ ...atlas, ...(body as object), id: "bot_new" }) });
    renderEditor(null);
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Pike");
    await userEvent.type(screen.getByRole("combobox", { name: "Primary model" }), "openai/gpt-6-mini");
    await userEvent.click(screen.getByRole("radio", { name: "hex" }));
    await userEvent.click(screen.getByRole("radio", { name: "Only bots I pick" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Juno/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /computer_exec/ }));
    await userEvent.click(screen.getByRole("button", { name: "Create bot" }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    const body = server.writes()[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      name: "Pike",
      glyph: "hex",
      routing: { primary: { provider: "prv_or", model: "openai/gpt-6-mini" }, fallbacks: [] },
      canMessage: ["bot_juno"],
      requireApprovalFor: ["computer_exec"],
      computer: { enabled: true, memoryMiB: 256 },
    });
  });

  it("deletes after confirmation and opens the direct chat", async () => {
    const server = mockApi({
      "DELETE /api/bots/bot_atlas": () => ({ ok: true }),
      "POST /api/conversations": () => ({ id: "conv_atlas", kind: "direct", title: "Atlas", botIds: ["bot_atlas"], maxBotTurns: 3, createdAt: 0, updatedAt: 0 }),
    });
    renderEditor();
    await userEvent.click(await screen.findByRole("button", { name: "Message" }));
    await waitFor(() => expect(server.writes()[0]).toEqual({ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["bot_atlas"] } }));

    await userEvent.click(screen.getByRole("button", { name: "Delete Atlas" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete bot" }));
    await waitFor(() => expect(server.writes().at(-1)).toEqual({ method: "DELETE", path: "/api/bots/bot_atlas", body: undefined }));
  });

  it("asks before leaving with unsaved changes", async () => {
    mockApi({});
    const { router } = renderEditor();
    await userEvent.type(await screen.findByRole("textbox", { name: "Role" }), " lead");
    void router.navigate({ to: "/chats" });
    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(router.state.location.pathname).toBe("/");
    expect((screen.getByRole("textbox", { name: "Role" }) as HTMLInputElement).value).toBe("Research lead");
  });
});
