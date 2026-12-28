import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Computer, PublicProvider } from "@botyard/core";
import type { ModelPolicy } from "@botyard/core";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { testAdmin } from "../../test/viewers.ts";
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
  computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all",
  requireApprovalFor: [],
  createdAt: 1,
  updatedAt: 2,
};
const juno: Bot = { ...atlas, id: "bot_juno", name: "Juno", glyph: "triangle", color: "#16856B" };

afterEach(resetFetch);

const policy = (id: string, name: string, isDefault = false): ModelPolicy => ({
  id,
  name,
  description: "",
  tasks: {},
  complexity: { enabled: true, recentTurns: 6, recentConversations: 5, thresholds: { standard: 0.35, complex: 0.7 }, judge: "uncertain", uncertainBand: 0.1, stepDownAfter: 3 },
  compaction: { enabled: true, triggerRatio: 0.7, keepRecentMessages: 12, toolOutputChars: 2000, summaryMaxTokens: 1500 },
  isDefault,
  createdAt: 0,
  updatedAt: 0,
});
const policies = [policy("pol_balanced", "Balanced", true), policy("pol_fast", "Fast and cheap")];

function renderEditor(bot: Bot | null = atlas, bots: Bot[] = [atlas, juno]) {
  return renderWithProviders(<BotEditor bot={bot ?? undefined} providers={providers} policies={policies} bots={bots} />);
}

describe("BotEditor", () => {
  it.each([
    [[], "No provider yet."],
    [[providers[2]!], "built-in demo model"],
    [providers, "Set a default policy or pin a model"],
  ] as const)("explains workspace routing without a default policy", async (available, explanation) => {
    mockApi({});
    renderWithProviders(<BotEditor bot={{ ...atlas, routing: undefined }} providers={[...available]} policies={[]} bots={[atlas]} />);
    expect(await screen.findByText((text) => text.includes(explanation))).toBeTruthy();
    expect(screen.getByRole("link", { name: "Manage policies" }).getAttribute("href")).toBe("/models/policies");
  });

  it("names the workspace idle default in the idle field's hint, without the word policy", async () => {
    mockApi({ "GET /api/coordinator/policy": () => ({ maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 }) });
    renderWithProviders(<BotEditor bot={atlas} providers={providers} policies={policies} bots={[atlas, juno]} />, undefined, { viewer: testMember });
    expect(await screen.findByText("Stops the computer after this many idle minutes. Empty uses the default (10 minutes).")).toBeTruthy();
  });

  it("puts the bot ID inside a collapsed disclosure", async () => {
    mockApi({});
    renderEditor();
    const details = (await screen.findByText("Bot ID")).closest("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain(atlas.id);
    expect(screen.getByRole("heading", { name: "Edit Atlas" }).closest("header")?.textContent).not.toContain(atlas.id);
  });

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

  it("connects with other people's bots only by both creators ticking, and shows where each stands", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as object), updatedAt: 3 }) });
    const mine = { ...atlas, connectedBots: ["bot_pike"] };
    const others: Bot[] = [
      { ...juno, createdBy: "u_mo", connectedBots: ["bot_atlas"] },
      { ...juno, id: "bot_pike", name: "Pike", createdBy: "u_ada" },
      { ...juno, id: "bot_wren", name: "Wren", createdBy: "u_sam", connectedBots: ["bot_atlas"] },
      { ...juno, id: "bot_sage", name: "Sage", createdBy: "u_sam" },
    ];
    // Atlas has no creator here, so every person's bot belongs to someone else.
    renderEditor(mine, [mine, ...others]);
    const group = (await screen.findByText("Other people’s bots")).closest("fieldset")!;
    const rows = within(group).getAllByRole("checkbox").map((box) => box.closest("label")!.textContent);
    // Requests first, then connected, then waiting, then the rest.
    // An admin manages Pike too, so it is the viewer's tick that is missing, not its creator's.
    expect(rows).toEqual([
      "JunoSomeone else’s botWants to talk with Atlas",
      "WrenSomeone else’s botWants to talk with Atlas",
      "PikeSomeone else’s botTick Atlas in Pike’s details too",
      "SageSomeone else’s botNot connected",
    ]);
    await userEvent.click(within(group).getByRole("checkbox", { name: /Juno/ }));
    expect(within(group).getByRole("checkbox", { name: /Juno/ }).closest("label")!.textContent).toContain("Connected");
    await userEvent.click(within(group).getByRole("checkbox", { name: /Pike/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: "PATCH", path: "/api/bots/bot_atlas", body: { connect: ["bot_juno"], disconnect: ["bot_pike"] } }]));
  });

  describe("arriving from a bot's request count", () => {
    const asker: Bot = { ...juno, createdBy: "u_mo", connectedBots: ["bot_atlas"] };
    it.each([
      ["an admin", testAdmin, atlas],
      ["the bot's creator, a member", testMember, { ...atlas, createdBy: testMember.id }],
    ] as const)("puts %s's focus on the first request and writes nothing", async (_who, viewer, bot) => {
      const server = mockApi({});
      renderWithProviders(<BotEditor bot={bot} providers={[]} bots={[bot, asker]} />, undefined, { viewer, path: "/chats/bots/bot_atlas#connections" });
      const box = await screen.findByRole("checkbox", { name: /Juno/ });
      await waitFor(() => expect(document.activeElement).toBe(box));
      expect(box.closest("label")!.textContent).toContain("Wants to talk with Atlas");
      expect(server.writes()).toEqual([]);
    });

    it("keeps focus where it was without the link's hash", async () => {
      mockApi({});
      renderWithProviders(<BotEditor bot={atlas} providers={[]} bots={[atlas, asker]} />, undefined, { path: "/chats/bots/bot_atlas" });
      const box = await screen.findByRole("checkbox", { name: /Juno/ });
      expect(document.activeElement).not.toBe(box);
    });

    it("moves focus when the count is chosen while the same bot's details are already open", async () => {
      mockApi({});
      const { router } = renderWithProviders(<BotEditor bot={atlas} providers={[]} bots={[atlas, asker]} />, undefined, { path: "/chats/bots/bot_atlas" });
      const box = await screen.findByRole("checkbox", { name: /Juno/ });
      expect(document.activeElement).not.toBe(box);
      router.history.push("/chats/bots/bot_atlas#connections");
      await waitFor(() => expect(document.activeElement).toBe(box));
      // Later edits do not pull focus back.
      const name = screen.getByRole("textbox", { name: "Name" });
      await userEvent.click(name);
      await userEvent.type(name, "x");
      expect(document.activeElement).toBe(name);
    });

    it("lands on the section, read-only, for someone who cannot answer", async () => {
      const server = mockApi({});
      const theirs = { ...atlas, createdBy: "u_sam" };
      renderWithProviders(<BotEditor bot={theirs} providers={[]} bots={[theirs, asker]} />, undefined, { viewer: testMember, path: "/chats/bots/bot_atlas#connections" });
      const box = await screen.findByRole("checkbox", { name: /Juno/ });
      expect(box.closest("fieldset[disabled]")).not.toBeNull();
      await waitFor(() => expect(document.activeElement?.id).toBe("connections"));
      expect(server.writes()).toEqual([]);
    });
  });

  it("says what each other bot can actually do: workspace, archived and member-owned peers", async () => {
    mockApi({});
    const mine = { ...atlas, createdBy: testMember.id, connectedBots: ["bot_ws", "bot_old", "bot_mo"] };
    const others: Bot[] = [
      { ...juno, id: "bot_ws", name: "Desk", createdBy: undefined },
      { ...juno, id: "bot_old", name: "Old", createdBy: "u_sam", connectedBots: ["bot_atlas"], archived: { at: 1, by: "u_sam", byName: "Sam", purgeAt: 9e12 } },
      { ...juno, id: "bot_mo", name: "Mo", createdBy: "u_sam" },
    ];
    renderWithProviders(<BotEditor bot={mine} providers={[]} bots={[mine, ...others]} />, undefined, { viewer: testMember });
    const group = (await screen.findByText("Other people’s bots")).closest("fieldset")!;
    const text = (name: RegExp) => within(group).getByRole("checkbox", { name }).closest("label")!.textContent;
    expect(text(/Desk/)).toBe("DeskWorkspace bot, run by adminsWaiting for an admin");
    expect(text(/Old/)).toContain("Archived, so they can't talk");
    expect(text(/Old/)).not.toContain("Connected");
    expect(text(/Mo/)).toBe("MoSomeone else’s botWaiting for its creator");
  });

  it("does not call an archived bot's connections connected", async () => {
    mockApi({});
    const archived = { ...atlas, createdBy: testMember.id, connectedBots: ["bot_juno", "bot_pike"], archived: { at: 1, by: testMember.id, byName: "Mo", purgeAt: 9e12 } };
    renderWithProviders(<BotEditor bot={archived} providers={[]} bots={[archived, { ...juno, createdBy: "u_sam", connectedBots: ["bot_atlas"] }, { ...juno, id: "bot_pike", name: "Pike", createdBy: "u_sam" }]} />, undefined, { viewer: testMember });
    const group = (await screen.findByText("Other people’s bots")).closest("fieldset")!;
    expect(within(group).getByRole("checkbox", { name: /Juno/ }).closest("label")!.textContent).toContain("Paused while Atlas is archived");
    // Ticked only on this side: nobody can answer for an archived bot until it is restored.
    expect(within(group).getByRole("checkbox", { name: /Pike/ }).closest("label")!.textContent).toContain("Paused while Atlas is archived");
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

  it("toggles the bot's computer setting and invalidates computers cache on save", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as object), updatedAt: 3 }) });
    const { client } = renderEditor();
    client.setQueryData(qk.computers.list, { items: [] });

    const toggle = await screen.findByRole("switch", { name: "Give this bot a computer" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(server.writes()).toEqual([
        { method: "PATCH", path: "/api/bots/bot_atlas", body: { computer: { ...atlas.computer, enabled: false } } },
      ]),
    );
    expect(client.getQueryState(qk.computers.list)?.isInvalidated).toBe(true);
  });

  it("offers disk sizes from the one the computer has upwards, and shows the server's refusal at the field", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": () => apiError(400, "invalid_request", "This bot's computer already has a 4096 MiB disk, and a disk cannot be made smaller. Choose 4096 MiB or more.") });
    const computer: Computer = { id: "cmp_bot_atlas", botId: "bot_atlas", name: "atlas-01", state: "stopped", provider: "unkernel", memoryMiB: 256, diskMiB: 1024, distro: "alpine", leases: [], createdAt: 1, updatedAt: 1 };
    renderWithProviders(<BotEditor bot={atlas} providers={providers} policies={policies} bots={[atlas, juno]} computer={computer} />);
    const disk = (await screen.findByRole("combobox", { name: "Disk" })) as HTMLSelectElement;
    expect(disk.selectedOptions[0]!.textContent).toBe("2 GiB");
    // Nothing below the 1 GiB disk the computer already has.
    expect([...disk.options].map((o) => o.textContent)).toEqual(["1 GiB", "2 GiB", "4 GiB", "5 GiB"]);
    await userEvent.selectOptions(disk, "4096");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    expect(server.writes()[0]!.body).toEqual({ computer: { ...atlas.computer, diskMiB: 4096 } });
    await screen.findByRole("alert");
    expect(document.getElementById(disk.getAttribute("aria-describedby")!)!.textContent).toBe("This bot's computer already has a 4096 MiB disk, and a disk cannot be made smaller. Choose 4096 MiB or more.");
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
        primary: atlas.routing!.primary,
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
    const server = mockApi({ "POST /api/bots": (body) => ({ ...atlas, ...(body as object), id: "bot_new" }) , "POST /api/conversations": () => ({ id: "conv_new", kind: "direct", title: "", botIds: ["bot_new"], maxBotTurns: 3, memberIds: [], createdAt: 0, updatedAt: 0 }) });
    // Juno is the viewer's too: "Only bots I pick" lists bots with the same creator.
    renderEditor(null, [atlas, { ...juno, createdBy: testAdmin.id }]);
    // Nobody writes a prompt: the form has no instructions field and says the bot will ask.
    expect(await screen.findByText(/its chat opens and it asks what you need/)).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /instructions|prompt/i })).toBeNull();
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Pike");
    await userEvent.click(screen.getByRole("radio", { name: /Pin a specific model/ }));
    await userEvent.type(screen.getByRole("combobox", { name: "Primary model" }), "openai/gpt-6-mini");
    await userEvent.click(screen.getByRole("radio", { name: "Twin antennae, hexagon badge" }));
    await userEvent.click(screen.getByRole("radio", { name: "Only bots I pick" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Juno/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /computer_exec/ }));
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    // The bot is created, then its chat is opened so it can ask what it is for.
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots", "/api/conversations"]));
    expect(server.writes()[1]!.body).toEqual({ kind: "direct", botIds: ["bot_new"] });
    const body = server.writes()[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      name: "Pike",
      glyph: "hex",
      routing: { primary: { provider: "prv_or", model: "openai/gpt-6-mini" }, fallbacks: [], overridePolicy: true },
      canMessage: ["bot_juno"],
      requireApprovalFor: ["computer_exec"],
      computer: { enabled: true, memoryMiB: 1024 },
    });
  });

  it("creates a bot on a chosen policy with a pinned tier", async () => {
    const server = mockApi({ "POST /api/bots": (body) => ({ ...atlas, routing: undefined, ...(body as object), id: "bot_new" }) , "POST /api/conversations": () => ({ id: "conv_new", kind: "direct", title: "", botIds: ["bot_new"], maxBotTurns: 3, memberIds: [], createdAt: 0, updatedAt: 0 }) });
    renderEditor(null);
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Pike");
    // New bots start on the workspace default policy.
    const select = screen.getByRole("combobox", { name: "Policy" }) as HTMLSelectElement;
    expect(select.selectedOptions[0]!.textContent).toBe("Workspace default (Balanced)");
    expect(screen.queryByRole("combobox", { name: "Primary model" })).toBeNull();
    await userEvent.selectOptions(select, "pol_fast");
    expect(screen.getByRole("link", { name: "Open Fast and cheap" }).getAttribute("href")).toBe("/models/policies/pol_fast");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Complexity tier" }), "simple");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    // The bot is created, then its chat is opened so it can ask what it is for.
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots", "/api/conversations"]));
    expect(server.writes()[1]!.body).toEqual({ kind: "direct", botIds: ["bot_new"] });
    const body = server.writes()[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: "Pike", modelPolicyId: "pol_fast", pinnedTier: "simple" });
    expect(body).not.toHaveProperty("routing");
  });

  it("moves a pinned bot onto the default policy, clearing its pinned model", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, routing: undefined, ...(body as object), updatedAt: 3 }) });
    renderEditor();
    const pinned = await screen.findByRole("radio", { name: /Pin a specific model/ });
    expect((pinned as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("Always tries this model and its fallbacks first, before the workspace policy.")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Primary model" })).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: /Use a model policy/ }));
    expect(screen.getByText(/Saving removes the pinned model/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: "PATCH", path: "/api/bots/bot_atlas", body: { routing: null } }]));
  });

  it("tells an admin a bot pinned before pins came first still tries the policy first, and saving can change that", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as object), updatedAt: 3 }) });
    renderEditor();
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("workspace default policy's models are still tried before anthropic/claude-sonnet-5.5");
    await userEvent.click(within(note).getByRole("button", { name: "Try the pinned model first" }));
    expect(screen.queryByRole("note")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: "PATCH", path: "/api/bots/bot_atlas", body: { routing: { ...atlas.routing, overridePolicy: true } } }]));
  });

  it("keeps a bot whose pin already comes first as it is, and leaves a legacy pin alone unless asked", async () => {
    const server = mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...atlas, ...(body as object), updatedAt: 3 }) });
    const pinnedFirst: Bot = { ...atlas, routing: { ...atlas.routing!, overridePolicy: true } };
    const { unmount } = renderEditor(pinnedFirst, [pinnedFirst, juno]);
    expect(await screen.findByRole("combobox", { name: "Primary model" })).toBeTruthy();
    expect(screen.queryByRole("note")).toBeNull();
    unmount();
    // Renaming a legacy pinned bot does not quietly change how it routes.
    renderEditor();
    const name = await screen.findByRole("textbox", { name: "Name" });
    await userEvent.type(name, "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: "PATCH", path: "/api/bots/bot_atlas", body: { name: "Atlas!" } }]));
  });

  it("shows members no model section and sends no model fields", async () => {
    const server = mockApi({ "POST /api/bots": (body) => ({ ...(body as object), id: "bot_new", createdAt: 0, updatedAt: 0 }) , "POST /api/conversations": () => ({ id: "conv_new", kind: "direct", title: "", botIds: ["bot_new"], maxBotTurns: 3, memberIds: [], createdAt: 0, updatedAt: 0 }) });
    const memberBot: Bot = { ...juno, routing: undefined };
    const { container } = renderWithProviders(<BotEditor providers={[]} bots={[memberBot]} />, undefined, { viewer: testMember });
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Pike");
    await userEvent.type(screen.getByRole("textbox", { name: "Role" }), "Helper");
    const text = container.textContent ?? "";
    for (const word of ["Model routing", "Primary model", "Provider", "Policy", "Fallback", "OpenRouter", "Complexity tier"]) expect(text).not.toContain(word);
    expect(screen.queryByRole("combobox", { name: /model/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    // The bot is created, then its chat is opened so it can ask what it is for.
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots", "/api/conversations"]));
    expect(server.writes()[1]!.body).toEqual({ kind: "direct", botIds: ["bot_new"] });
    const body = server.writes()[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: "Pike", role: "Helper" });
    for (const key of ["routing", "modelPolicyId", "pinnedTier"]) expect(body).not.toHaveProperty(key);
    // A member's editor never asks for providers or policies.
    expect(server.calls.some((c) => c.path.startsWith("/api/providers") || c.path.startsWith("/api/models"))).toBe(false);
  });

  it("reconciles copy with server auto-rewrite flag, lets managers inspect/edit standing instructions, and lets them restart setup", async () => {
    const ready: Bot = { ...atlas, instructions: "You research things carefully.", setup: { state: "ready", purpose: "Researches questions and cites sources.", revision: 2, source: "setup", updatedAt: 1_700_000_000_000 } };
    const server = mockApi({
      "GET /api/features": () => ({ autoRewriteInstructions: false, memory: true }),
      "PATCH /api/bots/bot_atlas": (body) => ({
        ...ready,
        instructions: (body as { instructions?: string }).instructions ?? ready.instructions,
        setup: {
          ...ready.setup!,
          purpose: (body as { purpose?: string }).purpose ?? ready.setup!.purpose,
          revision: 3,
          source: "admin",
          updatedAt: 1_700_000_001_000,
        },
        updatedAt: 10,
      }),
      "POST /api/bots/bot_atlas/setup/restart": () => ({ ...ready, instructions: "", setup: { state: "pending", purpose: "", revision: 3 }, updatedAt: 11 }),
    });
    renderEditor(ready);
    const card = await screen.findByRole("region", { name: "What it does" });
    expect(within(card).getByText("Researches questions and cites sources.")).toBeTruthy();
    // Honest copy when automatic chat rewrites are off (the server default).
    expect(await within(card).findByText(/Automatic instruction updates from chat are off on this server/)).toBeTruthy();
    expect(within(card).getByText("You research things carefully.")).toBeTruthy();
    expect(within(card).getByRole("link", { name: "Manage bot memory" }).getAttribute("href")).toContain("/memory");

    // Manager can directly edit standing instructions and public summary.
    await userEvent.click(within(card).getByRole("button", { name: "Edit instructions" }));
    const box = within(card).getByRole("textbox", { name: "Standing instructions" });
    await userEvent.clear(box);
    await userEvent.type(box, "Always verify sources twice.");
    const summaryBox = within(card).getByRole("textbox", { name: "Public summary" });
    await userEvent.clear(summaryBox);
    await userEvent.type(summaryBox, "Verifies research twice.");
    await userEvent.click(within(card).getByRole("button", { name: "Save instructions" }));
    await waitFor(() =>
      expect(server.writes()).toContainEqual({
        method: "PATCH",
        path: "/api/bots/bot_atlas",
        body: { instructions: "Always verify sources twice.", purpose: "Verifies research twice.", ifSetupRevision: 2 },
      }),
    );
    expect(await screen.findByText("Instructions saved.")).toBeTruthy();

    await userEvent.click(within(card).getByRole("button", { name: "Start setup again" }));
    await userEvent.click(within(card).getByRole("button", { name: "Start again" }));
    await waitFor(() => expect(server.writes().at(-1)?.path).toBe("/api/bots/bot_atlas/setup/restart"));
    expect(await within(card).findByText("Setting up")).toBeTruthy();
    expect(within(card).getByText(/hasn.t been told what it.s for yet/)).toBeTruthy();
  });

  it("reflects enabled auto-rewrite flag and lets a member creator edit their own bot's standing instructions", async () => {
    const owned: Bot = {
      ...juno,
      routing: undefined,
      createdBy: testMember.id,
      instructions: "Keep notes crisp.",
      setup: { state: "ready", purpose: "Takes crisp notes.", revision: 1, source: "setup" },
    };
    const server = mockApi({
      "GET /api/features": () => ({ autoRewriteInstructions: true, memory: true }),
      "PATCH /api/bots/bot_juno": (body) => ({
        ...owned,
        instructions: (body as { instructions?: string }).instructions ?? owned.instructions,
        setup: { ...owned.setup!, revision: 2, source: "manager" },
        updatedAt: 20,
      }),
    });
    renderWithProviders(<BotEditor bot={owned} providers={[]} bots={[owned]} />, undefined, { viewer: testMember });
    const card = await screen.findByRole("region", { name: "What it does" });
    expect(await within(card).findByText(/automatic chat reviews are on for this server/i)).toBeTruthy();
    expect(within(card).getByText("Keep notes crisp.")).toBeTruthy();
    await userEvent.click(within(card).getByRole("button", { name: "Edit instructions" }));
    const box = within(card).getByRole("textbox", { name: "Standing instructions" });
    await userEvent.clear(box);
    await userEvent.type(box, "Keep notes in bullets.");
    await userEvent.click(within(card).getByRole("button", { name: "Save instructions" }));
    await waitFor(() =>
      expect(server.writes()).toContainEqual({
        method: "PATCH",
        path: "/api/bots/bot_juno",
        body: { instructions: "Keep notes in bullets.", purpose: "Takes crisp notes.", ifSetupRevision: 1 },
      }),
    );
  });

  it("keeps unsaved instruction drafts open when saving another bot field and shows archived copy for managers", async () => {
    const owned: Bot = {
      ...juno,
      routing: undefined,
      createdBy: testMember.id,
      instructions: "Keep notes crisp.",
      setup: { state: "ready", purpose: "Takes crisp notes.", revision: 1, source: "setup" },
    };
    mockApi({
      "GET /api/features": () => apiError(503, "unavailable", "Features endpoint unavailable."),
      "PATCH /api/bots/bot_juno": (body) => ({ ...owned, ...(body as object), updatedAt: 99 }),
    });
    renderWithProviders(<BotEditor bot={owned} providers={[]} bots={[owned]} />, undefined, { viewer: testMember });
    const card = await screen.findByRole("region", { name: "What it does" });
    // Failed /api/features renders neutral copy + retry, never falsely asserting auto-rewrite is off.
    expect(await within(card).findByRole("button", { name: "Retry server capability check" })).toBeTruthy();
    expect(within(card).queryByText(/Automatic instruction updates from chat are off/i)).toBeNull();

    await userEvent.click(within(card).getByRole("button", { name: "Edit instructions" }));
    const box = within(card).getByRole("textbox", { name: "Standing instructions" });
    await userEvent.type(box, " Unsaved draft.");
    await userEvent.type(screen.getByRole("textbox", { name: "Role" }), " lead");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true));
    // Saving the main form bumped bot.updatedAt, but the instructions draft is preserved!
    expect((within(card).getByRole("textbox", { name: "Standing instructions" }) as HTMLTextAreaElement).value).toContain("Unsaved draft.");
  });

  it("shows an error alert when saving standing instructions fails", async () => {
    const ready: Bot = { ...atlas, instructions: "Initial.", setup: { state: "ready", purpose: "Helps.", revision: 1 } };
    mockApi({
      "GET /api/features": () => ({ autoRewriteInstructions: false, memory: true }),
      "PATCH /api/bots/bot_atlas": () => apiError(500, "server_error", "Could not save right now."),
    });
    renderEditor(ready);
    const card = await screen.findByRole("region", { name: "What it does" });
    await userEvent.click(within(card).getByRole("button", { name: "Edit instructions" }));
    const box = within(card).getByRole("textbox", { name: "Standing instructions" });
    await userEvent.type(box, " More.");
    await userEvent.click(within(card).getByRole("button", { name: "Save instructions" }));
    expect((await within(card).findByRole("alert")).textContent).toContain("Could not save right now.");
  });

  it("does not show non-manager members the instructions, and offers no edit or restart controls", async () => {
    mockApi({ "GET /api/features": () => ({ autoRewriteInstructions: false, memory: true }) });
    const theirs: Bot = { ...juno, routing: undefined, createdBy: "someone_else", setup: { state: "ready", purpose: "Writes release notes.", revision: 1 } };
    renderWithProviders(<BotEditor bot={{ ...theirs, instructions: "SECRET-PROMPT" }} providers={[]} bots={[theirs]} />, undefined, { viewer: testMember });
    const card = await screen.findByRole("region", { name: "What it does" });
    expect(within(card).getByText("Writes release notes.")).toBeTruthy();
    expect(screen.queryByText("SECRET-PROMPT")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Edit instructions" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "Start setup again" })).toBeNull();
    expect(within(card).getByRole("link", { name: "View bot memory" })).toBeTruthy();
  });

  it("deletes after confirmation and opens the direct chat", async () => {
    const server = mockApi({
      "DELETE /api/bots/bot_atlas": () => ({ ok: true }),
      "POST /api/conversations": () => ({ id: "conv_atlas", kind: "direct", title: "Atlas", botIds: ["bot_atlas"], maxBotTurns: 3, createdAt: 0, updatedAt: 0 }),
    });
    renderEditor();
    await userEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await waitFor(() => expect(server.writes()[0]).toEqual({ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["bot_atlas"] } }));

    await userEvent.click(screen.getByRole("button", { name: "Delete Atlas…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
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

  describe("unsaved standing instructions", () => {
    const ready: Bot = { ...atlas, instructions: "Cite sources.", setup: { state: "ready", purpose: "Researches.", revision: 1, source: "setup" } };
    const editInstructions = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Edit instructions" }));
      await userEvent.type(screen.getByRole("textbox", { name: "Standing instructions" }), " Be brief.");
    };

    it("asks before leaving with only the instructions changed, and keeps the draft", async () => {
      mockApi({});
      const { router } = renderEditor(ready);
      await editInstructions();
      void router.navigate({ to: "/chats" });
      const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
      expect(router.state.location.pathname).toBe("/");
      expect((screen.getByRole("textbox", { name: "Standing instructions" }) as HTMLTextAreaElement).value).toBe("Cite sources. Be brief.");
    });

    it.each(["Save instructions", "Cancel"])("lets you leave after %s", async (choice) => {
      mockApi({ "PATCH /api/bots/bot_atlas": (body) => ({ ...ready, instructions: (body as Bot).instructions, setup: { ...ready.setup!, revision: 2 }, updatedAt: 9 }) });
      const { router } = renderEditor(ready);
      await editInstructions();
      const card = screen.getByRole("region", { name: "What it does" });
      await userEvent.click(within(card).getByRole("button", { name: choice }));
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "Standing instructions" })).toBeNull());
      void router.navigate({ to: "/chats" });
      await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
    });

    it("asks before archiving, then drops the draft", async () => {
      const server = mockApi({ "POST /api/bots/bot_atlas/archive": () => ({ ...ready, updatedAt: 9 }) });
      renderEditor(ready);
      await editInstructions();
      await userEvent.click(screen.getByRole("button", { name: "Archive Atlas" }));
      expect(server.writes()).toEqual([]);
      const dialog = await screen.findByRole("dialog", { name: "Discard your changes and archive?" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Discard and archive" }));
      await waitFor(() => expect(server.writes()).toHaveLength(1));
      expect(screen.queryByRole("textbox", { name: "Standing instructions" })).toBeNull();
    });
  });

  describe("ownership", () => {
    const memberAtlas: Bot = { ...atlas, routing: undefined, createdBy: "u_someone_else" };

    it("shows a member someone else's bot read-only, with who can change it, and still lets them message it", async () => {
      const server = mockApi({ "POST /api/conversations": () => ({ id: "conv_atlas", kind: "direct", title: "Atlas", botIds: ["bot_atlas"], maxBotTurns: 3, createdAt: 0, updatedAt: 0 }) });
      renderWithProviders(<BotEditor bot={memberAtlas} providers={[]} bots={[memberAtlas]} />, undefined, { viewer: testMember });
      expect(await screen.findByText(/Only the person who created it, or an admin, can change or delete it\./)).toBeTruthy();
      // Disabled through the surrounding fieldset (the input's own property stays false, as in browsers).
      for (const name of ["Name", "Role"]) expect(screen.getByRole("textbox", { name }).closest("fieldset")?.disabled).toBe(true);
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
      await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/conversations"]));
    });

    it("says only an admin can change a bot with no creator", async () => {
      mockApi({});
      renderWithProviders(<BotEditor bot={{ ...memberAtlas, createdBy: undefined }} providers={[]} bots={[memberAtlas]} />, undefined, { viewer: testMember });
      expect(await screen.findByText(/Only an admin can change or delete it\./)).toBeTruthy();
    });

    it("lets a member change and delete a bot they created", async () => {
      mockApi({});
      renderWithProviders(<BotEditor bot={{ ...memberAtlas, createdBy: testMember.id }} providers={[]} bots={[memberAtlas]} />, undefined, { viewer: testMember });
      expect((await screen.findByRole("textbox", { name: "Name" })).closest("fieldset")?.disabled).toBe(false);
      expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Delete Atlas…" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Archive Atlas" })).toBeTruthy();
      expect(screen.queryByText(/can change or delete it/)).toBeNull();
    });

    it("lets an admin change anyone's bot", async () => {
      mockApi({});
      renderEditor({ ...atlas, createdBy: "u_someone_else" });
      expect((await screen.findByRole("textbox", { name: "Name" })).closest("fieldset")?.disabled).toBe(false);
      expect(screen.getByRole("button", { name: "Delete Atlas…" })).toBeTruthy();
    });
  });
});
