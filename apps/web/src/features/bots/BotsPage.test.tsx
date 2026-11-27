import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { atlas, balanced, policy, providers } from "../models/testkit.ts";
import { BotsPage } from "./BotsPage.tsx";
import { apiError, mockApi, resetFetch } from "./testApi.ts";

afterEach(resetFetch);

const pinned: Bot = { ...atlas, id: "bot_pike", name: "Pike", modelPolicyId: undefined, routing: { primary: { provider: "prv_or", model: "openai/gpt-6-mini" }, fallbacks: [{ provider: "prv_demo", model: "demo" }] } };
const onDefault: Bot = { ...atlas, id: "bot_wren", name: "Wren", modelPolicyId: undefined };
const fast = policy("pol_fast", "Fast");

describe("Bots roster", () => {
  it("shows admins each bot's policy or pinned model", async () => {
    mockApi({
      "GET /api/bots": () => ({ items: [{ ...atlas, modelPolicyId: "pol_fast" }, pinned, onDefault] }),
      "GET /api/providers": () => ({ items: providers }),
      "GET /api/models/policies": () => ({ items: [balanced, fast] }),
      "GET /api/computers": () => ({ items: [] }),
    });
    renderWithProviders(<BotsPage />);
    const list = await screen.findByRole("navigation", { name: "Bots" });
    await within(list).findByText("Fast");
    const rows = within(list).getAllByRole("link");
    expect(rows[0]!.textContent).toContain("PolicyFast");
    expect(rows[1]!.textContent).toContain("openai/gpt-6-mini");
    expect(rows[1]!.textContent).toContain("+1");
    expect(rows[2]!.textContent).toContain("Balanced (default)");
  });

  it("shows members no model text and never asks for providers or policies", async () => {
    const member = (b: Bot) => {
      const { routing: _r, modelPolicyId: _p, pinnedTier: _t, ...rest } = b;
      return rest;
    };
    const api = mockApi({ "GET /api/bots": () => ({ items: [member(atlas), member(pinned)] }), "GET /api/computers": () => ({ items: [] }) });
    renderWithProviders(<BotsPage />, undefined, { viewer: testMember });
    const list = await screen.findByRole("navigation", { name: "Bots" });
    await within(list).findByText("Pike");
    const text = list.textContent ?? "";
    for (const word of ["Policy", "gpt", "demo", "OpenRouter", "Balanced"]) expect(text).not.toContain(word);
    expect(api.calls.some((c) => c.path.startsWith("/api/providers") || c.path.startsWith("/api/models"))).toBe(false);
  });
});

const DAY = 86_400_000;
const archivedAgo = (b: Bot, days: number, by = testAdmin.id, byName = testAdmin.name): Bot => {
  const at = Date.now() - days * DAY;
  return { ...b, archived: { at, by, byName, purgeAt: at + BOT_ARCHIVE_RETENTION_MS } };
};
const quill: Bot = { ...atlas, id: "bot_quill", name: "Quill", createdBy: testAdmin.id };
const moss: Bot = { ...atlas, id: "bot_moss", name: "Moss", createdBy: "u_sam" };

function stubWidth(wide: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width: 900px") ? wide : false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

describe("Archiving from the roster", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("leaves archived bots out of the roster and links to them with a count", async () => {
    stubWidth(true);
    mockApi({ "GET /api/bots": () => ({ items: [atlas, archivedAgo(quill, 3), archivedAgo(moss, 26)] }), "GET /api/computers": () => ({ items: [] }) });
    renderWithProviders(<BotsPage />);
    const list = await screen.findByRole("navigation", { name: "Bots" });
    await within(list).findByText("Atlas");
    expect(within(list).queryByText("Quill")).toBeNull();
    expect(within(list).queryByText("Moss")).toBeNull();
    const link = within(list).getByRole("link", { name: /Archived/ });
    expect(link.getAttribute("href")).toBe("/bots/archived");
    expect(link.textContent).toContain("2");
  });

  it("has no Archived row when nothing is archived", async () => {
    stubWidth(true);
    mockApi({ "GET /api/bots": () => ({ items: [atlas] }), "GET /api/computers": () => ({ items: [] }) });
    renderWithProviders(<BotsPage />);
    const list = await screen.findByRole("navigation", { name: "Bots" });
    await within(list).findByText("Atlas");
    expect(within(list).queryByRole("link", { name: /Archived/ })).toBeNull();
  });

  it("archives from the ⋯ menu on desktop, and Undo restores it", async () => {
    stubWidth(true);
    let stored: Bot = { ...atlas, createdBy: testAdmin.id };
    const server = mockApi({
      "GET /api/bots": () => ({ items: [stored] }),
      "GET /api/computers": () => ({ items: [] }),
      "GET /api/bots/bot_atlas": () => stored,
      "POST /api/bots/bot_atlas/archive": () => (stored = archivedAgo(stored, 0)),
      "POST /api/bots/bot_atlas/restore": () => {
        const { archived: _a, ...rest } = stored;
        return (stored = rest);
      },
    });
    renderWithProviders(<BotsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Message Atlas", "Archive", "Delete permanently…"]);
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    const toast = await screen.findByText("Atlas archived. Deleted for good in 30 days.");
    await waitFor(() => expect(within(screen.getByRole("navigation", { name: "Bots" })).queryByText("Atlas")).toBeNull());
    await userEvent.click(within(toast.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/archive", "/api/bots/bot_atlas/restore"]));
    await within(screen.getByRole("navigation", { name: "Bots" })).findByText("Atlas");
  });

  it("an old Undo does nothing once the bot was restored and archived again", async () => {
    stubWidth(true);
    let stored: Bot = { ...atlas, createdBy: testAdmin.id };
    let archives = 0;
    const server = mockApi({
      "GET /api/bots": () => ({ items: [stored] }),
      "GET /api/computers": () => ({ items: [] }),
      "GET /api/bots/bot_atlas": () => stored,
      // Each archive gets its own time.
      "POST /api/bots/bot_atlas/archive": () => (stored = { ...archivedAgo(stored, 0), archived: { ...archivedAgo(stored, 0).archived!, at: Date.now() + ++archives } }),
      // As the server does: a restore naming an older archive is refused.
      "POST /api/bots/bot_atlas/restore": (body) =>
        (body as { archivedAt?: number } | undefined)?.archivedAt !== stored.archived?.at
          ? apiError(409, "changed", "Atlas changed after you archived it, so nothing was undone.")
          : stored,
    });
    renderWithProviders(<BotsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Archive" }));
    const first = (await screen.findByText("Atlas archived. Deleted for good in 30 days.")).closest("[role=status]") as HTMLElement;
    const undo = within(first).getByRole("button", { name: "Undo" });
    // Meanwhile, elsewhere: restored and archived again.
    const { archived: _a, ...active } = stored;
    stored = { ...active, archived: { ...stored.archived!, at: stored.archived!.at + 1000 } };
    await userEvent.click(undo);
    expect(await screen.findByText("Atlas changed after you archived it, so nothing was undone.")).toBeTruthy();
    expect(server.writes().map((w) => [w.path, w.body])).toEqual([
      ["/api/bots/bot_atlas/archive", {}],
      ["/api/bots/bot_atlas/restore", { archivedAt: expect.any(Number) }],
    ]);
  });

  it("keeps the search box while it filters, even when the roster shrinks to five", async () => {
    stubWidth(true);
    const six = ["Atlas", "Juno", "Pike", "Wren", "Moss", "Quill"].map((name, i): Bot => ({ ...atlas, id: `bot_${i}`, name, createdBy: testAdmin.id }));
    let stored = six;
    mockApi({
      "GET /api/bots": () => ({ items: stored }),
      "GET /api/computers": () => ({ items: [] }),
      "POST /api/bots/bot_5/archive": () => archivedAgo(six[5]!, 0),
    });
    renderWithProviders(<BotsPage />);
    await userEvent.type(await screen.findByRole("searchbox", { name: "Search bots" }), "quill");
    stored = [...six.slice(0, 5), archivedAgo(six[5]!, 0)];
    await userEvent.click(screen.getByRole("button", { name: "Actions for Quill" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Archive" }));
    await screen.findByText("No bots match “quill”.");
    const box = screen.getByRole("searchbox", { name: "Search bots" });
    await userEvent.clear(box);
    await within(screen.getByRole("navigation", { name: "Bots" })).findByText("Atlas");
    expect(screen.queryByRole("searchbox", { name: "Search bots" })).toBeNull();
  });

  it("offers no menu and no swipe actions on someone else's bot to a member", async () => {
    stubWidth(true);
    mockApi({ "GET /api/bots": () => ({ items: [{ ...atlas, createdBy: "u_sam" }] }), "GET /api/computers": () => ({ items: [] }) });
    renderWithProviders(<BotsPage />, undefined, { viewer: testMember });
    await screen.findByText("Atlas");
    expect(screen.queryByRole("button", { name: "Actions for Atlas" })).toBeNull();
  });

  it("archives on a full swipe on phones", async () => {
    stubWidth(false);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(390);
    const server = mockApi({
      "GET /api/bots": () => ({ items: [{ ...atlas, createdBy: testAdmin.id }] }),
      "GET /api/computers": () => ({ items: [] }),
      "POST /api/bots/bot_atlas/archive": () => archivedAgo({ ...atlas, createdBy: testAdmin.id }, 0),
    });
    renderWithProviders(<BotsPage />);
    const row = (await screen.findByRole("link", { name: /Atlas/ })).parentElement!;
    const at = { pointerId: 1, pointerType: "touch", clientY: 100 };
    fireEvent.pointerDown(row, { ...at, clientX: 360 });
    for (const x of [340, 250, 100]) fireEvent.pointerMove(row, { ...at, clientX: x });
    fireEvent.pointerUp(row, { ...at, clientX: 100 });
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/archive"]));
    expect(await screen.findByText("Atlas archived. Deleted for good in 30 days.")).toBeTruthy();
  });
});

describe("Archived list", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("says who archived each bot, when, and how many days are left", async () => {
    stubWidth(true);
    mockApi({ "GET /api/bots": () => ({ items: [atlas, archivedAgo(quill, 3), archivedAgo(moss, 26, "u_sam", "Sam")] }) });
    renderWithProviders(<BotsPage />, undefined, { path: "/bots/archived" });
    const list = await screen.findByRole("navigation", { name: "Archived bot list" });
    const rows = await within(list).findAllByRole("link");
    expect(rows.map((r) => r.querySelector("strong")?.textContent)).toEqual(["Quill", "Moss"]);
    expect(rows[0]!.textContent).toContain("27 days left");
    expect(rows[0]!.textContent).toContain("Deleted in 27 days");
    expect(rows[0]!.textContent).toContain("Archived by you · 3 days ago");
    expect(rows[1]!.textContent).toContain("4 days left");
    expect(rows[1]!.textContent).toContain("Archived by Sam · 26 days ago");
    // Seven days or fewer: the danger colour.
    expect(within(rows[1]!).getByText("4 days left").parentElement!.className).toContain("text-danger");
    expect(within(rows[0]!).getByText("27 days left").parentElement!.className).not.toContain("text-danger");
    expect(within(list).queryByText("Atlas")).toBeNull();
    expect(screen.getByText(/Each one is deleted for good 30 days after it was archived\./)).toBeTruthy();
  });

  it("tells someone who can't restore a bot who can", async () => {
    stubWidth(true);
    mockApi({ "GET /api/bots": () => ({ items: [archivedAgo(moss, 2, "u_sam", "Sam")] }) });
    renderWithProviders(<BotsPage />, undefined, { path: "/bots/archived", viewer: testMember });
    expect(await screen.findByText("Only the person who created it or an admin can restore it.")).toBeTruthy();
  });

  it("gives no ⋯ menu on archived rows to someone who can't manage them", async () => {
    stubWidth(true);
    mockApi({ "GET /api/bots": () => ({ items: [archivedAgo(quill, 3), archivedAgo(moss, 26, "u_sam", "Sam")] }) });
    renderWithProviders(<BotsPage />, undefined, { path: "/bots/archived", viewer: testMember });
    await screen.findByText("Quill");
    expect(screen.queryByRole("button", { name: /Actions for/ })).toBeNull();
  });

  it("lets a manager restore from the archived row's menu", async () => {
    stubWidth(true);
    const server = mockApi({
      "GET /api/bots": () => ({ items: [archivedAgo(quill, 3), archivedAgo(moss, 26, "u_sam", "Sam")] }),
      "GET /api/computers": () => ({ items: [] }),
      "POST /api/bots/bot_quill/restore": () => quill,
    });
    renderWithProviders(<BotsPage />, undefined, { path: "/bots/archived" });
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Quill" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Restore Quill", "Delete now…"]);
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Restore Quill" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_quill/restore"]));
    expect(await screen.findByText("Quill restored. Routines the archive paused run again.")).toBeTruthy();
  });

  it("says when nothing is archived", async () => {
    stubWidth(true);
    mockApi({ "GET /api/bots": () => ({ items: [atlas] }) });
    renderWithProviders(<BotsPage />, undefined, { path: "/bots/archived" });
    expect(await screen.findByText("Nothing archived.")).toBeTruthy();
  });
});
