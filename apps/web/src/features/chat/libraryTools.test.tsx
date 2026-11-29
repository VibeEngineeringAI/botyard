import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Bot } from "@botyard/core";
import { describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { ToolCall, type ToolContext } from "./ToolCall.tsx";
import { classifyTool, toToolView } from "./tools.ts";
import type { ChatPart } from "./types.ts";

const view = (part: Record<string, unknown>) => toToolView(part as unknown as ChatPart)!;
const atlas = { id: "bot_atlas", name: "Atlas", color: "#3867C8", glyph: "circle" } as unknown as Bot;
const ctx: ToolContext = { conversationId: "c1", bot: atlas, bots: new Map([[atlas.id, atlas]]) };

describe("classifyTool for Library tools", () => {
  it("classifies all four library tools as library", () => {
    expect(classifyTool("library_save", false)).toBe("library");
    expect(classifyTool("library_load", false)).toBe("library");
    expect(classifyTool("library_list", false)).toBe("library");
    expect(classifyTool("library_send", false)).toBe("library");
  });
});

describe("library_save and library_load", () => {
  it("renders library_save as a compact file row linking to /library", async () => {
    const v = view({
      type: "tool-library_save",
      toolCallId: "t1",
      state: "output-available",
      input: { path: "/workspace/export.csv", name: "sales-q4.csv" },
      output: { id: "lib_1", name: "sales-q4.csv", bytes: 4096, contentType: "text/csv" },
    });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const note = await screen.findByRole("note", { name: "Library save: sales-q4.csv" });
    expect(note.textContent).toContain("Saved sales-q4.csv to Library");
    expect(note.textContent).toContain("4.0 KiB");
    expect(within(note).getByRole("link", { name: "Open Library" }).getAttribute("href")).toBe("/library");
  });

  it("renders library_load as a compact file row linking to /library", async () => {
    const v = view({
      type: "tool-library_load",
      toolCallId: "t2",
      state: "output-available",
      input: { file: "sales-q4.csv", path: "/tmp/sales-q4.csv" },
      output: { path: "/tmp/sales-q4.csv", bytes: 4096 },
    });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const note = await screen.findByRole("note", { name: "Library load: sales-q4.csv" });
    expect(note.textContent).toContain("Loaded sales-q4.csv to /tmp/sales-q4.csv");
    expect(note.textContent).toContain("4.0 KiB");
    expect(within(note).getByRole("link", { name: "Open Library" }).getAttribute("href")).toBe("/library");
  });
});

describe("library_list", () => {
  it("renders a collapsed list of files and destinations", async () => {
    const v = view({
      type: "tool-library_list",
      toolCallId: "t3",
      state: "output-available",
      input: { query: "episode" },
      output: {
        items: [
          { id: "lib_1", name: "Episode 01.mp4", bytes: 1024 * 1024, contentType: "video/mp4", pinned: true, createdAt: 1700000000000 },
          { id: "lib_2", name: "Episode 02.mp4", bytes: 2 * 1024 * 1024, contentType: "video/mp4", pinned: false, createdAt: 1700000001000 },
        ],
        destinations: [
          { id: "ferrofin", name: "Ferrofin media", description: "Media library", kind: "folder", folders: ["shows", "movies"], subfolders: true, access: "everyone", requireApproval: true, maxFileMiB: 20480 },
        ],
      },
    });
    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const block = await screen.findByRole("region", { name: "Tool call: list Library" });
    expect(block.textContent).toContain("Checked Library for “episode”");
    expect(block.textContent).toContain("2 files · 1 destination");
    // Collapsed by default
    expect(within(block).queryByText("Episode 01.mp4")).toBeNull();

    await userEvent.click(within(block).getByRole("button", { name: "Expand" }));
    expect(within(block).getByText("Episode 01.mp4")).toBeTruthy();
    expect(within(block).getByText("Pinned")).toBeTruthy();
    expect(within(block).getByText("Ferrofin media")).toBeTruthy();
    expect(within(block).getByText("shows, movies")).toBeTruthy();
    expect(within(block).getByRole("link", { name: "Open Library" }).getAttribute("href")).toBe("/library");
  });
});

describe("library_send", () => {
  it("renders an approval card with destination, folder, file name, and server reason", async () => {
    const onRespond = vi.fn(async () => {});
    const v = view({
      type: "tool-library_send",
      toolCallId: "t4",
      state: "approval-requested",
      input: {
        file: "lib_ep1",
        destination: "Ferrofin media",
        folder: "shows/Danny Go!/Season 01",
        name: "Episode 01.mp4",
      },
      approval: {
        id: "ap_send",
        requestReason: "Sends Episode 01.mp4 to Ferrofin media at shows/Danny Go!/Season 01/Episode 01.mp4.",
      },
    });

    render(<ApprovalCard view={v} botName="Atlas" onRespond={onRespond} />);
    expect(screen.getByText("Atlas wants to send Episode 01.mp4 to Ferrofin media")).toBeTruthy();
    expect(screen.getByText("Sends Episode 01.mp4 to Ferrofin media at shows/Danny Go!/Season 01/Episode 01.mp4.")).toBeTruthy();
    const details = screen.getByLabelText("Send details");
    expect(within(details).getByText("Ferrofin media")).toBeTruthy();
    expect(within(details).getByText("shows/Danny Go!/Season 01")).toBeTruthy();
    expect(within(details).getByText("Episode 01.mp4")).toBeTruthy();
    expect(screen.queryByLabelText("Parameters")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onRespond).toHaveBeenCalledWith(true);
  });

  it("renders the finished library_send result with destination path and next hint", async () => {
    const v = view({
      type: "tool-library_send",
      toolCallId: "t5",
      state: "output-available",
      input: { file: "lib_ep1", destination: "ferrofin", folder: "shows", name: "Episode 01.mp4" },
      output: {
        destination: "Ferrofin media",
        path: "shows/Episode 01.mp4",
        bytes: 10 * 1024 * 1024,
        next: "Call scan_library for the Shows library so the files appear.",
        message: "Sent Episode 01.mp4 to Ferrofin media.",
      },
      approval: { id: "ap_send", approved: true },
    });

    renderWithProviders(<ToolCall view={v} ctx={ctx} />);
    const card = await screen.findByRole("region", { name: "Sent to Ferrofin media" });
    expect(within(card).getByLabelText("Destination path").textContent).toBe("shows/Episode 01.mp4");
    expect(within(card).getByText("Call scan_library for the Shows library so the files appear.")).toBeTruthy();
    expect(within(card).getByText("Sent Episode 01.mp4 to Ferrofin media.")).toBeTruthy();
    expect(within(card).getByRole("link", { name: "Open Library" }).getAttribute("href")).toBe("/library");
  });

  it("renders denied and error states plainly and falls back on unexpected output", async () => {
    const denied = view({
      type: "tool-library_send",
      toolCallId: "t6",
      state: "output-denied",
      input: { file: "clip.mp4", destination: "Ferrofin media" },
      approval: { id: "ap6", approved: false },
    });
    const { unmount } = renderWithProviders(<ToolCall view={denied} ctx={ctx} />);
    expect((await screen.findByRole("note")).textContent).toBe("Didn't send clip.mp4 to Ferrofin media");
    unmount();

    const failed = view({
      type: "tool-library_send",
      toolCallId: "t7",
      state: "output-error",
      input: { file: "clip.mp4", destination: "Ferrofin media" },
      errorText: "A file with that name already exists.",
    });
    const { unmount: unmount2 } = renderWithProviders(<ToolCall view={failed} ctx={ctx} />);
    expect((await screen.findByRole("note")).textContent).toBe("Couldn't send clip.mp4 to Ferrofin media: A file with that name already exists.");
    unmount2();

    const weird = view({
      type: "tool-library_send",
      toolCallId: "t8",
      state: "output-available",
      input: { file: "clip.mp4", destination: "ferrofin" },
      output: { ok: true },
    });
    renderWithProviders(<ToolCall view={weird} ctx={ctx} />);
    expect(await screen.findByRole("region", { name: "Tool call: library_send" })).toBeTruthy();
  });
});
