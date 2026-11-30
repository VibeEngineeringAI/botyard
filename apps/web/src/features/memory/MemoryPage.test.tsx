import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, MemoryEntry, MemoryListResponse } from "@botyard/core";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { apiError, mockApi, resetFetch } from "../bots/testApi.ts";
import { parseMemorySlashCommand, unescapeMemorySlashCommand, validateTagsInput } from "./logic.ts";
import { MemoryPage } from "./MemoryPage.tsx";

afterEach(resetFetch);

const atlas: Bot = {
  id: "bot_atlas",
  name: "Atlas",
  role: "Research",
  instructions: "",
  color: "#3867C8",
  glyph: "circle",
  computer: { enabled: false, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: false },
  canMessage: "all",
  requireApprovalFor: [],
  createdBy: testAdmin.id,
  createdAt: 1,
  updatedAt: 2,
};

const sampleUserEntry: MemoryEntry = {
  id: "mem_01",
  scope: "user",
  ownerId: testMember.id,
  title: "Preferred tone",
  content: "Keep answers brief and concrete.",
  tags: ["style"],
  pinned: true,
  source: { type: "bot", botId: "bot_atlas", conversationId: "conv_42", userId: testMember.id },
  revision: 1,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const sampleWorkspaceEntry: MemoryEntry = {
  id: "mem_ws_1",
  scope: "workspace",
  title: "Deploy window",
  content: "Deploy on Tuesday mornings UTC.",
  tags: ["ops"],
  pinned: false,
  source: { type: "manual", userId: testAdmin.id },
  revision: 2,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_500_000,
};

function listBody(items: MemoryEntry[], canEdit: boolean): MemoryListResponse {
  return {
    items,
    canEdit,
    usage: { entries: items.length, maxEntries: 100, bytes: items.length * 120, maxBytes: 131072 },
  };
}

describe("MemoryPage", () => {
  it("lists user memories with provenance, and supports create, edit (with ifRevision), pin, and delete", async () => {
    let entries: MemoryEntry[] = [sampleUserEntry];
    const server = mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/user": () => listBody(entries, true),
      "POST /api/memory/user": (body) => {
        const b = body as { title: string; content: string; tags?: string[]; pinned?: boolean };
        const created: MemoryEntry = {
          id: "mem_02",
          scope: "user",
          ownerId: testMember.id,
          title: b.title,
          content: b.content,
          tags: b.tags ?? [],
          pinned: b.pinned ?? false,
          source: { type: "manual", userId: testMember.id },
          revision: 1,
          createdAt: 1_700_001_000_000,
          updatedAt: 1_700_001_000_000,
        };
        entries = [created, ...entries];
        return created;
      },
      "PATCH /api/memory/user/mem_01": (body) => {
        const b = body as Partial<MemoryEntry>;
        entries = entries.map((e) => (e.id === "mem_01" ? { ...e, ...b, revision: e.revision + 1 } : e));
        return entries.find((e) => e.id === "mem_01");
      },
      "DELETE /api/memory/user/mem_01": () => {
        entries = entries.filter((e) => e.id !== "mem_01");
        return { ok: true };
      },
    });

    renderWithProviders(<MemoryPage />, undefined, { viewer: testMember, path: "/memory" });

    // Shows entry, provenance, and source conversation link.
    expect(await screen.findByText("Preferred tone")).toBeTruthy();
    expect(screen.getByText(/Saved by Atlas/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "View source chat" }).getAttribute("href")).toBe("/chats/conv_42");

    // Create a new entry.
    await userEvent.click(screen.getByRole("button", { name: "Add memory" }));
    const createDialog = await screen.findByRole("dialog", { name: "Add memory" });
    await userEvent.type(within(createDialog).getByRole("textbox", { name: "Title" }), "Timezone");
    await userEvent.type(within(createDialog).getByRole("textbox", { name: "Content" }), "America/Chicago");
    await userEvent.type(within(createDialog).getByRole("textbox", { name: "Tags" }), "profile, tz");
    await userEvent.click(within(createDialog).getByRole("button", { name: "Save memory" }));
    await waitFor(() =>
      expect(server.writes()).toContainEqual({
        method: "POST",
        path: "/api/memory/user",
        body: { title: "Timezone", content: "America/Chicago", tags: ["profile", "tz"], pinned: false },
      }),
    );

    // Edit existing entry (sends ifRevision: 1).
    await userEvent.click(await screen.findByRole("button", { name: "Edit Preferred tone" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit memory" });
    const contentInput = within(editDialog).getByRole("textbox", { name: "Content" });
    await userEvent.clear(contentInput);
    await userEvent.type(contentInput, "Always use bullet lists.");
    await userEvent.click(within(editDialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(server.writes()).toContainEqual({
        method: "PATCH",
        path: "/api/memory/user/mem_01",
        body: { title: "Preferred tone", content: "Always use bullet lists.", tags: ["style"], pinned: true, ifRevision: 1 },
      }),
    );

    // Unpin entry.
    await userEvent.click(await screen.findByRole("button", { name: "Unpin Preferred tone" }));
    await waitFor(() =>
      expect(server.writes().some((w) => w.method === "PATCH" && w.path === "/api/memory/user/mem_01" && (w.body as { pinned?: boolean }).pinned === false)).toBe(true),
    );

    // Delete entry.
    await userEvent.click(screen.getByRole("button", { name: "Delete Preferred tone" }));
    const delDialog = await screen.findByRole("dialog", { name: "Delete memory?" });
    await userEvent.click(within(delDialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(server.writes().some((w) => w.method === "DELETE" && w.path === "/api/memory/user/mem_01")).toBe(true));
  });

  it("shows workspace memory read-only for members and editable for admins", async () => {
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/workspace": () => listBody([sampleWorkspaceEntry], false),
    });
    renderWithProviders(<MemoryPage />, undefined, { viewer: testMember, path: "/memory?scope=workspace" });
    expect(await screen.findByText("Deploy window")).toBeTruthy();
    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add memory" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit Deploy window/ })).toBeNull();
  });

  it("renders load error with retry and shows server error inside the editor dialog", async () => {
    let failLoad = true;
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/user": () => (failLoad ? apiError(503, "unavailable", "Memory store is offline.") : listBody([], true)),
      "POST /api/memory/user": () => apiError(400, "secret_rejected", "Never store credentials in memory."),
    });
    renderWithProviders(<MemoryPage />, undefined, { viewer: testMember, path: "/memory" });
    expect(await screen.findByText("Couldn't load memory")).toBeTruthy();
    expect(screen.getByText("Memory store is offline.")).toBeTruthy();

    failLoad = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add memory" }));
    const dialog = await screen.findByRole("dialog", { name: "Add memory" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Title" }), "Key");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Content" }), "sk-proj-secret");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save memory" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Never store credentials in memory.");
  });

  it("recovers from 412 precondition_failed conflicts via Load latest and validates tags without silent truncation", async () => {
    let latestEntry: MemoryEntry = { ...sampleUserEntry, content: "Server updated content.", revision: 2 };
    let rejectStale = true;
    const server = mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/user": () => listBody([rejectStale ? sampleUserEntry : latestEntry], true),
      "GET /api/memory/user/mem_01": () => latestEntry,
      "PATCH /api/memory/user/mem_01": (body) => {
        const b = body as { content?: string; ifRevision?: number };
        if (b.ifRevision !== latestEntry.revision) {
          return apiError(412, "precondition_failed", "This memory was changed elsewhere. Reload to see the latest version.");
        }
        latestEntry = { ...latestEntry, content: b.content ?? latestEntry.content, revision: latestEntry.revision + 1 };
        return latestEntry;
      },
    });

    renderWithProviders(<MemoryPage />, undefined, { viewer: testMember, path: "/memory" });
    await userEvent.click(await screen.findByRole("button", { name: "Edit Preferred tone" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit memory" });

    // Oversized tag is blocked client-side rather than silently truncated.
    const tagsInput = within(dialog).getByRole("textbox", { name: "Tags" });
    await userEvent.clear(tagsInput);
    await userEvent.type(tagsInput, "a".repeat(40));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("exceeds 32 characters");
    expect(server.writes()).toHaveLength(0);

    await userEvent.clear(tagsInput);
    await userEvent.type(tagsInput, "style");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("changed elsewhere");

    rejectStale = false;
    await userEvent.click(within(dialog).getByRole("button", { name: "Load latest" }));
    await waitFor(() =>
      expect((within(dialog).getByRole("textbox", { name: "Content" }) as HTMLTextAreaElement).value).toBe("Server updated content."),
    );

    const contentBox = within(dialog).getByRole("textbox", { name: "Content" });
    await userEvent.clear(contentBox);
    await userEvent.type(contentBox, "Merged content.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(server.writes().at(-1)).toEqual({
        method: "PATCH",
        path: "/api/memory/user/mem_01",
        body: { title: "Preferred tone", content: "Merged content.", tags: ["style"], pinned: true, ifRevision: 2 },
      }),
    );
  });

  it("shows bot list load errors instead of 'No bots yet' and explains archived bot read-only state", async () => {
    let failBots = true;
    const archivedAtlas: Bot = { ...atlas, archived: { at: 100, by: testAdmin.id, byName: "Admin", purgeAt: 1000 } };
    mockApi({
      "GET /api/bots": () => (failBots ? apiError(503, "unavailable", "Bot store unavailable.") : { items: [archivedAtlas] }),
      "GET /api/memory/bots/bot_atlas": () => listBody([], false),
    });
    renderWithProviders(<MemoryPage />, undefined, { viewer: testAdmin, path: "/memory?scope=bot" });
    expect(await screen.findByText("Couldn't load bots")).toBeTruthy();
    expect(screen.queryByText("No bots yet")).toBeNull();

    failBots = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/is archived\. Restore it from Bot details/i)).toBeTruthy();
  });
});

describe("MemoryPage ways back", () => {
  it("opens the chat with the bot whose memory is shown, and links to its details", async () => {
    const server = mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/bots/bot_atlas": () => listBody([], true),
      "POST /api/conversations": () => ({ id: "conv_7", kind: "direct", botIds: ["bot_atlas"], ownerId: testAdmin.id, createdAt: 1, updatedAt: 1 }),
    });
    const { router } = renderWithProviders(<MemoryPage />, undefined, { viewer: testAdmin, path: "/memory?scope=bot&botId=bot_atlas" });

    expect((await screen.findByRole("link", { name: "Bot details" })).getAttribute("href")).toBe("/chats/bots/bot_atlas");
    await userEvent.click(screen.getByRole("button", { name: "Open chat with Atlas" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/conv_7"));
    expect(server.writes()).toEqual([{ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["bot_atlas"] } }]);
  });

  it("says why the chat could not be opened and stays on the page", async () => {
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/bots/bot_atlas": () => listBody([], true),
      "POST /api/conversations": () => apiError(503, "unavailable", "The chat store is offline."),
    });
    const { router } = renderWithProviders(<MemoryPage />, undefined, { viewer: testAdmin, path: "/memory?scope=bot&botId=bot_atlas" });
    await userEvent.click(await screen.findByRole("button", { name: "Open chat with Atlas" }));
    expect(await screen.findByText("The chat store is offline.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/memory");
  });

  it("offers no chat for an archived bot, only its details", async () => {
    const archivedAtlas: Bot = { ...atlas, archived: { at: 100, by: testAdmin.id, byName: "Admin", purgeAt: 1000 } };
    mockApi({
      "GET /api/bots": () => ({ items: [archivedAtlas] }),
      "GET /api/memory/bots/bot_atlas": () => listBody([], false),
    });
    renderWithProviders(<MemoryPage />, undefined, { viewer: testAdmin, path: "/memory?scope=bot&botId=bot_atlas" });
    expect(await screen.findByRole("link", { name: "Bot details" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Open chat/ })).toBeNull();
  });

  it("goes back to where Memory was opened from, even after switching scope", async () => {
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/bots/bot_atlas": () => listBody([], true),
      "GET /api/memory/user": () => listBody([sampleUserEntry], true),
    });
    const { router } = renderWithProviders(<MemoryPage />, undefined, { viewer: testAdmin, path: "/chats/conv_42" });
    await router.navigate({ to: "/memory", search: { scope: "bot", botId: "bot_atlas" } } as never);

    await screen.findByRole("button", { name: "Back" });
    await userEvent.click(screen.getByRole("tab", { name: "My memory" }));
    expect(await screen.findByText("Preferred tone")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/conv_42"));
  });

  it("shows no Back when Memory is the first page opened", async () => {
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/memory/user": () => listBody([sampleUserEntry], true),
    });
    renderWithProviders(<MemoryPage />, undefined, { viewer: testMember, path: "/memory" });
    expect(await screen.findByText("Preferred tone")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });
});

describe("parseMemorySlashCommand & validateTagsInput", () => {
  it("parses /memory commands with quotes, tags, aliases, and //memory escape", () => {
    expect(parseMemorySlashCommand("hello")).toBeNull();
    expect(parseMemorySlashCommand("/memory")).toEqual({ scope: "user" });
    expect(parseMemorySlashCommand("/memory", "bot_1")).toEqual({ scope: "bot", botId: "bot_1" });
    expect(parseMemorySlashCommand("/memory mine timezone", "bot_1")).toEqual({ scope: "user", q: "timezone" });
    expect(parseMemorySlashCommand("/memory me timezone", "bot_1")).toEqual({ scope: "user", q: "timezone" });
    expect(parseMemorySlashCommand('/memory workspace "deploy window"', "bot_1")).toEqual({ scope: "workspace", q: "deploy window" });
    expect(parseMemorySlashCommand('/memory workspace tag:ops "deploy window"', "bot_1")).toEqual({ scope: "workspace", tag: "ops", q: "deploy window" });
    expect(parseMemorySlashCommand("/memory release notes", "bot_1")).toEqual({ scope: "bot", botId: "bot_1", q: "release notes" });
    expect(parseMemorySlashCommand("//memory literal", "bot_1")).toBeNull();
    expect(unescapeMemorySlashCommand("//memory literal")).toBe("/memory literal");
    expect(unescapeMemorySlashCommand("/memory literal")).toBeNull();
  });

  it("validates tag count and length limits without silently dropping values", () => {
    expect(validateTagsInput("a, b, a")).toEqual({ tags: ["a", "b"] });
    expect(validateTagsInput("a,b,c,d,e,f,g,h,i").error).toContain("at most 8 tags");
    expect(validateTagsInput("x".repeat(33)).error).toContain("exceeds 32 characters");
  });
});
