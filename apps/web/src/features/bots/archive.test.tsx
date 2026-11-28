import { act, screen, waitFor, within } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Computer, Routine } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core/rules";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { ArchivedBar, ArchivedGroupBar } from "../chat/ArchivedBar.tsx";
import { qk } from "../../lib/queryKeys.ts";
import { atlas } from "../models/testkit.ts";
import { activeBots, agoLabel, daysLeft, DeleteBotDialog, useBotArchive } from "./archive.tsx";
import { BotEditor } from "./BotEditor.tsx";
import { setFetch } from "../../lib/api.ts";
import { mockApi, resetFetch } from "./testApi.ts";

afterEach(resetFetch);

/** A fetch that answers `held` only when told to; lists are empty and anything else is an error. Records writes. */
function holdFetch(held: string) {
  let release: (body: unknown) => void = () => {};
  const calls: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const key = `${method} ${new URL(String(input), "http://test").pathname}`;
    if (method !== "GET") calls.push(key);
    if (key === held) return new Promise<Response>((r) => (release = (body) => r(Response.json(body))));
    if (method === "GET") return Response.json({ items: [] });
    return Response.json({ error: { code: "unexpected", message: key } }, { status: 500 });
  }) as typeof fetch);
  return { calls, release: (body: unknown) => release(body) };
}

const DAY = 86_400_000;
const mine: Bot = { ...atlas, createdBy: testMember.id };
const archived = (b: Bot, daysAgo = 3, by = testMember.id, byName = testMember.name): Bot => {
  const at = Date.now() - daysAgo * DAY;
  return { ...b, archived: { at, by, byName, purgeAt: at + BOT_ARCHIVE_RETENTION_MS } };
};
const computer = (over: Partial<Computer> = {}): Computer => ({
  id: "cmp_1",
  botId: atlas.id,
  name: "atlas-01",
  state: "stopped",
  provider: "mock",
  memoryMiB: 512,
  distro: "alpine",
  leases: [],
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const routine = (id: string, over: Partial<Routine> = {}) => ({ id, name: `Routine ${id}`, botId: atlas.id, ...over }) as Routine;

describe("words", () => {
  it("offers only active bots, keeping an existing choice", () => {
    const a = archived(atlas);
    const other = { ...atlas, id: "bot_b" };
    expect(activeBots([a, other]).map((b) => b.id)).toEqual(["bot_b"]);
    expect(activeBots([a, other], [atlas.id]).map((b) => b.id)).toEqual([atlas.id, "bot_b"]);
  });

  it("counts days left, rounding up, and never below zero", () => {
    const now = 1_000_000_000_000;
    const bot = { archived: { at: now - 3 * DAY, by: "u", byName: "U", purgeAt: now - 3 * DAY + BOT_ARCHIVE_RETENTION_MS } };
    expect(daysLeft(bot, now)).toBe(27);
    expect(daysLeft(bot, now + 26.5 * DAY)).toBe(1);
    expect(daysLeft(bot, now + 40 * DAY)).toBe(0);
    expect(agoLabel(now, now + 30_000)).toBe("just now");
    expect(agoLabel(now, now + 3 * 3_600_000)).toBe("3 hours ago");
    expect(agoLabel(now, now + DAY)).toBe("1 day ago");
  });
});

describe("DeleteBotDialog", () => {
  it("names what goes, from the computer and routines", async () => {
    mockApi({
      "GET /api/computers": () => ({ items: [computer({ lastSnapshot: { key: "k", at: 0, bytes: 9e9, storedBytes: 2.1 * 1024 ** 3 } })] }),
      "GET /api/routines": () => ({ items: [routine("r1"), routine("r2"), routine("r3", { botId: "bot_other" })] }),
    });
    renderWithProviders(<DeleteBotDialog bot={atlas} open onClose={() => {}} />);
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    expect(await within(dialog).findByText("Its computer and 2.1 GiB of saved files are erased.")).toBeTruthy();
    expect(await within(dialog).findByText("2 routines stop for good.")).toBeTruthy();
    expect(within(dialog).getByText("Chats with Atlas stay readable, but no one can message it.")).toBeTruthy();
    expect(within(dialog).getByText("Group chats Atlas is in become read-only, for the other bots too.")).toBeTruthy();
    expect(within(dialog).getByText("This can't be undone.")).toBeTruthy();
    expect(within(dialog).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Close", "Archive instead", "Cancel", "Delete Atlas"]);
  });

  it("says the files are erased without a size when none is known, and leaves out routines for members", async () => {
    const server = mockApi({ "GET /api/computers": () => ({ items: [computer()] }) });
    renderWithProviders(<DeleteBotDialog bot={mine} open onClose={() => {}} />, undefined, { viewer: testMember });
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    expect(await within(dialog).findByText("Its computer and saved files are erased.")).toBeTruthy();
    expect(within(dialog).queryByText(/routine/)).toBeNull();
    expect(server.calls.some((c) => c.path === "/api/routines")).toBe(false);
  });

  it("says nothing is erased for a bot with no computer", async () => {
    mockApi({ "GET /api/computers": () => ({ items: [] }), "GET /api/routines": () => ({ items: [] }) });
    renderWithProviders(<DeleteBotDialog bot={{ ...atlas, computer: { ...atlas.computer, enabled: false } }} open onClose={() => {}} />);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("It has no computer, so no files are erased.")).toBeTruthy();
    expect(await within(dialog).findByText("No routines use it.")).toBeTruthy();
  });

  it("does not offer Archive instead for an archived bot, and deletes it", async () => {
    let closed = false;
    const server = mockApi({ "GET /api/computers": () => ({ items: [] }), "GET /api/routines": () => ({ items: [] }), "DELETE /api/bots/bot_atlas": () => ({ ok: true }) });
    renderWithProviders(<DeleteBotDialog bot={archived(atlas)} open onClose={() => (closed = true)} />);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Archive instead" })).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: "DELETE", path: "/api/bots/bot_atlas", body: undefined }]));
    await waitFor(() => expect(closed).toBe(true));
  });

  it("disables Delete while Archive instead is on its way", async () => {
    const held = holdFetch("POST /api/bots/bot_atlas/archive");
    renderWithProviders(<DeleteBotDialog bot={atlas} open onClose={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Archive instead" }));
    const del = screen.getByRole("button", { name: "Delete Atlas" }) as HTMLButtonElement;
    await waitFor(() => expect(del.disabled).toBe(true));
    await userEvent.click(del);
    expect(held.calls).toEqual(["POST /api/bots/bot_atlas/archive"]);
    await act(async () => held.release(archived(atlas, 0)));
  });

  it("disables Archive instead while Delete is on its way", async () => {
    const held = holdFetch("DELETE /api/bots/bot_atlas");
    renderWithProviders(<DeleteBotDialog bot={atlas} open onClose={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete Atlas" }));
    const archiveInstead = screen.getByRole("button", { name: "Archive instead" }) as HTMLButtonElement;
    await waitFor(() => expect(archiveInstead.disabled).toBe(true));
    await userEvent.click(archiveInstead);
    expect(held.calls).toEqual(["DELETE /api/bots/bot_atlas"]);
    await act(async () => held.release({ ok: true }));
  });

  it("archives instead when asked", async () => {
    const server = mockApi({ "GET /api/computers": () => ({ items: [] }), "GET /api/routines": () => ({ items: [] }), "POST /api/bots/bot_atlas/archive": () => archived(atlas, 0) });
    renderWithProviders(<DeleteBotDialog bot={atlas} open onClose={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Archive instead" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/archive"]));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
  });
});

describe("An archived bot's page", () => {
  it("is read-only under a banner with Restore and Delete now, and lists what is paused", async () => {
    const server = mockApi({
      "GET /api/routines": () => ({ items: [routine("r1", { name: "Morning digest", pausedByArchive: true }), routine("r2", { name: "Weekly" })] }),
      "GET /api/conversations": () => ({ items: [] }),
      "POST /api/bots/bot_atlas/restore": () => mine,
    });
    renderWithProviders(<BotEditor bot={archived(mine)} providers={[]} bots={[archived(mine)]} />, undefined, { viewer: testMember });
    const banner = await screen.findByRole("region", { name: "Atlas is archived" });
    expect(within(banner).getByText("Archived 3 days ago by you")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Name" }).closest("fieldset")?.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive Atlas" })).toBeNull();
    expect(screen.getByText(/so a new bot can't be called Atlas/)).toBeTruthy();
    const card = screen.getByRole("region", { name: "While it's archived" });
    expect(await within(card).findByText("Morning digest")).toBeTruthy();
    expect(within(card).queryByText("Weekly")).toBeNull();
    expect(within(banner).getByRole("button", { name: "Delete now…" })).toBeTruthy();
    await userEvent.click(within(banner).getByRole("button", { name: "Restore Atlas" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/restore"]));
  });

  it("tells someone who can't manage it who can restore it", async () => {
    mockApi({ "GET /api/routines": () => ({ items: [] }), "GET /api/conversations": () => ({ items: [] }) });
    const other = archived({ ...atlas, createdBy: "u_sam" }, 1, "u_sam", "Sam");
    renderWithProviders(<BotEditor bot={other} providers={[]} bots={[other]} />, undefined, { viewer: testMember });
    const banner = await screen.findByRole("region", { name: "Atlas is archived" });
    expect(within(banner).getByText("Archived 1 day ago by Sam")).toBeTruthy();
    expect(within(banner).getByText(/Only the person who created it or an admin can restore it\./)).toBeTruthy();
    expect(within(banner).queryByRole("button")).toBeNull();
  });

  it("only promises files back when its computer has saved some", async () => {
    mockApi({ "GET /api/routines": () => ({ items: [] }), "GET /api/conversations": () => ({ items: [] }) });
    const bot = archived(mine);
    const { unmount } = renderWithProviders(<BotEditor bot={bot} providers={[]} bots={[bot]} computer={computer()} />, undefined, { viewer: testMember });
    let banner = await screen.findByRole("region", { name: "Atlas is archived" });
    expect(banner.textContent).not.toMatch(/saved files/);
    expect(screen.getByRole("region", { name: "While it's archived" }).textContent).toContain("Its computer is stopped. It has no saved files.");
    unmount();
    const saved = computer({ lastSnapshot: { key: "k", at: 0, bytes: 1024 ** 3 } });
    renderWithProviders(<BotEditor bot={bot} providers={[]} bots={[bot]} computer={saved} />, undefined, { viewer: testMember });
    banner = await screen.findByRole("region", { name: "Atlas is archived" });
    expect(banner.textContent).toMatch(/Restoring brings back its saved files and starts the routines it paused again\./);
  });

  it("asks before archiving over unsaved changes", async () => {
    const server = mockApi({ "POST /api/bots/bot_atlas/archive": () => archived(mine, 0) });
    renderWithProviders(<BotEditor bot={mine} providers={[]} bots={[mine]} />, undefined, { viewer: testMember });
    await userEvent.type(await screen.findByRole("textbox", { name: "Role" }), " lead");
    await userEvent.click(screen.getByRole("button", { name: "Archive Atlas" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard your changes and archive?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(server.writes()).toEqual([]);
    expect((screen.getByRole("textbox", { name: "Role" }) as HTMLInputElement).value).toBe("Research lead");
    await userEvent.click(screen.getByRole("button", { name: "Archive Atlas" }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Discard your changes and archive?" })).getByRole("button", { name: "Discard and archive" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/archive"]));
  });

  it("keeps unsaved changes on screen, read-only, when the bot is archived elsewhere", async () => {
    mockApi({ "GET /api/routines": () => ({ items: [] }), "GET /api/conversations": () => ({ items: [] }) });
    function Live() {
      const q = useQuery({ queryKey: qk.bots.detail(mine.id), queryFn: () => mine, initialData: mine, staleTime: Infinity });
      return <BotEditor bot={q.data} providers={[]} bots={[q.data]} />;
    }
    const { client, router } = renderWithProviders(<Live />, undefined, { viewer: testMember });
    await userEvent.type(await screen.findByRole("textbox", { name: "Role" }), " lead");
    act(() => client.setQueryData(qk.bots.detail(mine.id), { ...archived(mine, 0), updatedAt: 99 }));
    const alert = await screen.findByText(/Atlas was archived while you were editing, so your changes can't be saved\./);
    expect((screen.getByRole("textbox", { name: "Role" }) as HTMLInputElement).value).toBe("Research lead");
    expect(screen.getByRole("textbox", { name: "Role" }).closest("fieldset")?.disabled).toBe(true);
    expect(router.state.location.pathname).toBe("/");
    // Discarding shows the stored bot, still archived and read-only, at the same address.
    await userEvent.click(within(alert.closest("[role=alert]") as HTMLElement).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Role" }) as HTMLInputElement).value).toBe("Research"));
    expect(screen.queryByText(/was archived while you were editing/)).toBeNull();
    expect(router.state.location.pathname).toBe("/");
  });

  it("offers Archive and Delete permanently on an active bot", async () => {
    const server = mockApi({ "POST /api/bots/bot_atlas/archive": () => archived(mine, 0) });
    renderWithProviders(<BotEditor bot={mine} providers={[]} bots={[mine]} />, undefined, { viewer: testMember });
    const section = (await screen.findByRole("heading", { name: "Archive or delete" })).closest("section")!;
    expect(within(section).getByText(/You or an admin can restore it within 30 days/)).toBeTruthy();
    await userEvent.click(within(section).getByRole("button", { name: "Archive Atlas" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/archive"]));
  });
});

describe("ArchivedBar (a direct chat with an archived bot)", () => {
  it("offers Restore and Delete now to someone who manages the bot", async () => {
    const server = mockApi({ "POST /api/bots/bot_atlas/restore": () => mine });
    renderWithProviders(<ArchivedBar bot={archived(mine)} hasFiles />, undefined, { viewer: testMember });
    const bar = await screen.findByRole("region", { name: "Atlas is archived" });
    expect(bar.textContent).toMatch(/Atlas is archived and can't answer\. It's deleted for good on .+ unless you restore it\. Its files come back with it\./);
    expect(within(bar).getByRole("button", { name: "Delete now…" })).toBeTruthy();
    await userEvent.click(within(bar).getByRole("button", { name: "Restore Atlas" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/restore"]));
  });

  it("tells everyone else who to ask", async () => {
    mockApi({});
    const other = archived({ ...atlas, createdBy: "u_sam" }, 1, "u_sam", "Sam");
    renderWithProviders(<ArchivedBar bot={other} hasFiles />, undefined, { viewer: testMember });
    const bar = await screen.findByRole("region", { name: "Atlas is archived" });
    expect(bar.textContent).toMatch(/To keep it, ask the person who created it or an admin to restore it\./);
    expect(within(bar).queryByRole("button")).toBeNull();
  });

  it("names the admin role for a bot with no creator", async () => {
    mockApi({});
    const legacy = archived({ ...atlas, createdBy: undefined }, 1, testAdmin.id, testAdmin.name);
    renderWithProviders(<ArchivedBar bot={legacy} hasFiles={false} />, undefined, { viewer: testMember });
    expect((await screen.findByRole("region", { name: "Atlas is archived" })).textContent).toMatch(/ask an admin to restore it/);
  });
});

describe("ArchivedGroupBar (a group whose bots are all archived)", () => {
  it("offers to restore the bots the viewer manages", async () => {
    const server = mockApi({ "POST /api/bots/bot_atlas/restore": () => mine });
    const theirs = archived({ ...atlas, id: "bot_juno", name: "Juno", createdBy: "u_sam" }, 1, "u_sam", "Sam");
    renderWithProviders(<ArchivedGroupBar bots={[archived(mine), theirs]} />, undefined, { viewer: testMember });
    const bar = await screen.findByRole("region", { name: "Every bot here is archived" });
    expect(within(bar).queryByRole("button", { name: "Restore Juno" })).toBeNull();
    await userEvent.click(within(bar).getByRole("button", { name: "Restore Atlas" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/bot_atlas/restore"]));
  });
});

describe("Undo toasts", () => {
  function Buttons({ bot }: { bot: Bot }) {
    const { archive, restore } = useBotArchive();
    return (
      <>
        <button type="button" onClick={() => archive.mutate(bot)}>
          archive
        </button>
        <button type="button" onClick={() => restore.mutate({ bot })}>
          restore
        </button>
      </>
    );
  }

  it("says so, and offers no Undo, when a restore landed before the archive finished", async () => {
    mockApi({ "POST /api/bots/bot_atlas/archive": () => atlas });
    renderWithProviders(<Buttons bot={atlas} />);
    await userEvent.click(await screen.findByRole("button", { name: "archive" }));
    expect(await screen.findByText("Atlas was restored before archiving finished, so it stays active.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("does not claim a restore or an Undo worked when the bot was archived again meanwhile", async () => {
    mockApi({ "POST /api/bots/bot_atlas/archive": () => archived(atlas, 0), "POST /api/bots/bot_atlas/restore": () => archived(atlas, 0) });
    renderWithProviders(<Buttons bot={atlas} />);
    await userEvent.click(await screen.findByRole("button", { name: "restore" }));
    expect(await screen.findByText("Atlas was archived again before the restore finished, so it stays archived.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "archive" }));
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getAllByText("Atlas was archived again before the restore finished, so it stays archived.")).toHaveLength(2));
    expect(screen.queryByText(/restored\. Routines/)).toBeNull();
  });

  it("a restore takes the Undo away, and archiving again shows only the new one", async () => {
    mockApi({ "POST /api/bots/bot_atlas/archive": () => archived(atlas, 0), "POST /api/bots/bot_atlas/restore": () => atlas });
    renderWithProviders(<Buttons bot={atlas} />);
    await userEvent.click(await screen.findByRole("button", { name: "archive" }));
    await screen.findByRole("button", { name: "Undo" });
    await userEvent.click(screen.getByRole("button", { name: "restore" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "archive" }));
    await userEvent.click(screen.getByRole("button", { name: "archive" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(1));
  });
});
