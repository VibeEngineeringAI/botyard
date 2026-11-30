import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Bot, LibraryFile, LibraryUsage, PublicDestination } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchWorkspaceEvent } from "../../lib/events.ts";
import { setLibraryUploadTransport } from "../../lib/library.ts";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { LibraryPage } from "./LibraryPage.tsx";

afterEach(() => {
  resetFetch();
  setLibraryUploadTransport(null);
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const now = Date.now();

const atlas = { id: "bot_atlas", name: "Atlas", color: "#3867C8", glyph: "circle" } as unknown as Bot;

const makeFile = (over: Partial<LibraryFile> = {}): LibraryFile => ({
  id: "lib_1",
  ownerId: "u_1",
  name: "quarterly-report.pdf",
  contentType: "application/pdf",
  bytes: 2 * 1024 * 1024,
  sha256: "deadbeef",
  source: { type: "computer", botId: "bot_atlas", path: "/workspace/quarterly-report.pdf" },
  pinned: false,
  expiresAt: now + 12 * DAY,
  createdAt: now - 2 * DAY,
  updatedAt: now - 2 * DAY,
  ...over,
});

const sampleUsage: LibraryUsage = {
  bytes: 2 * 1024 * 1024,
  files: 1,
  quotaBytes: 100 * 1024 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
  retentionDays: 14,
};

const ferrofin: PublicDestination = {
  id: "ferrofin",
  name: "Ferrofin media",
  description: "Media server folders for shows and movies.",
  kind: "folder",
  folders: ["shows", "movies"],
  subfolders: true,
  access: "everyone",
  requireApproval: true,
  maxFileMiB: 20_480,
};

const dropbox: PublicDestination = {
  id: "archive",
  name: "Archive drop",
  description: "Fixed folders only.",
  kind: "folder",
  folders: ["inbox", "receipts"],
  subfolders: false,
  access: "admins",
  requireApproval: true,
  maxFileMiB: 1024,
};

describe("LibraryPage", () => {
  it("explains the Library in the empty state", async () => {
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/library": () => ({ items: [] }),
      "GET /api/library/usage": () => ({ ...sampleUsage, bytes: 0, files: 0 }),
    });

    renderWithProviders(<LibraryPage />);
    expect(await screen.findByText("Your Library is empty")).toBeTruthy();
    expect(screen.getByText(/Files you upload or your bots save from their computers/)).toBeTruthy();
  });

  it("lists files newest first with bot source, size, age, expiry, usage bar and download link", async () => {
    const newer = makeFile({ id: "lib_new", name: "episode-01.mp4", bytes: 50 * 1024 * 1024, source: { type: "computer", botId: "bot_atlas", path: "/tmp/ep1.mp4" }, pinned: false, expiresAt: now + 12 * DAY });
    const pinned = makeFile({ id: "lib_pin", name: "handbook.pdf", bytes: 512 * 1024, source: { type: "upload" }, pinned: true, expiresAt: undefined, createdAt: now - 5 * DAY });

    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/library": () => ({ items: [newer, pinned] }),
      "GET /api/library/usage": () => ({ ...sampleUsage, bytes: newer.bytes + pinned.bytes, files: 2 }),
    });

    renderWithProviders(<LibraryPage />);
    const table = await screen.findByRole("table", { name: "Library files" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("episode-01.mp4");
    expect(rows[0]!.textContent).toContain("50 MiB");
    expect(rows[0]!.textContent).toContain("Atlas");
    expect(rows[0]!.textContent).toContain("deleted in 12 days");

    expect(rows[1]!.textContent).toContain("handbook.pdf");
    expect(rows[1]!.textContent).toContain("Uploaded");
    expect(rows[1]!.textContent).toContain("Pinned");
    expect(rows[1]!.textContent).not.toContain("deleted in");

    const download = within(rows[0]!).getByRole("link", { name: "Download episode-01.mp4" });
    expect(download.getAttribute("href")).toBe("/api/library/lib_new/content");
    expect(download.getAttribute("download")).toBe("episode-01.mp4");

    const usageBar = screen.getByRole("progressbar", { name: "Library storage used" });
    expect(usageBar.getAttribute("aria-valuemax")).toBe(String(sampleUsage.quotaBytes));
    expect(screen.getByText(/Unpinned files deleted after 14 days/)).toBeTruthy();
  });

  it("filters files when searching", async () => {
    const f1 = makeFile({ id: "lib_1", name: "invoice-jan.pdf" });
    const f2 = makeFile({ id: "lib_2", name: "video-clip.mp4" });
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/library": (_b, url) => {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return { items: [f1, f2].filter((f) => f.name.toLowerCase().includes(q)) };
      },
      "GET /api/library/usage": () => sampleUsage,
    });

    renderWithProviders(<LibraryPage />);
    expect(await screen.findByText("invoice-jan.pdf")).toBeTruthy();
    expect(screen.getByText("video-clip.mp4")).toBeTruthy();

    await userEvent.type(screen.getByRole("searchbox", { name: "Search Library files" }), "video");
    await waitFor(() => {
      expect(screen.queryByText("invoice-jan.pdf")).toBeNull();
      expect(screen.getByText("video-clip.mp4")).toBeTruthy();
    });
  });

  it("uploads with progress via picker and drag-and-drop, and shows 413/507 errors from the server", async () => {
    let files: LibraryFile[] = [];
    mockApi({
      "GET /api/bots": () => ({ items: [] }),
      "GET /api/library": () => ({ items: files }),
      "GET /api/library/usage": () => ({ ...sampleUsage, files: files.length }),
    });

    let finishUpload!: (f: LibraryFile) => void;
    let reportProgress!: (p: { loaded: number; total: number }) => void;
    setLibraryUploadTransport((file, opts) => {
      reportProgress = opts.onProgress!;
      return new Promise<LibraryFile>((resolve) => {
        finishUpload = resolve;
      });
    });

    renderWithProviders(<LibraryPage />);
    expect(await screen.findByText("Your Library is empty")).toBeTruthy();

    const input = screen.getByLabelText("Upload files to Library") as HTMLInputElement;
    const uploadFile = new File(["0123456789"], "notes.txt", { type: "text/plain" });
    await userEvent.upload(input, uploadFile);

    const progressBar = await screen.findByRole("progressbar", { name: "Uploading notes.txt" });
    expect(progressBar.getAttribute("aria-valuenow")).toBe("0");

    act(() => reportProgress({ loaded: 5, total: 10 }));
    expect(progressBar.getAttribute("aria-valuenow")).toBe("50");

    const created = makeFile({ id: "lib_up", name: "notes.txt", bytes: 10, source: { type: "upload" } });
    files = [created];
    act(() => finishUpload(created));

    expect(await screen.findByText("notes.txt")).toBeTruthy();
    expect(screen.queryByRole("progressbar", { name: "Uploading notes.txt" })).toBeNull();

    // Test 413 error via drag-and-drop
    setLibraryUploadTransport(null);
    mockApi({
      "GET /api/bots": () => ({ items: [] }),
      "GET /api/library": () => ({ items: files }),
      "GET /api/library/usage": () => ({ ...sampleUsage, files: files.length }),
      "POST /api/library": () => apiError(507, "quota_exceeded", "Your Library quota is full."),
    });

    const main = screen.getByRole("main");
    const dropped = new File(["big"], "huge.mkv", { type: "video/x-matroska" });
    fireEvent.drop(main, { dataTransfer: { types: ["Files"], files: [dropped] } });

    const uploadsRegion = await screen.findByRole("region", { name: "Uploads" });
    const alert = await within(uploadsRegion).findByRole("alert");
    expect(alert.textContent).toContain("Your Library quota is full.");
  });

  it("renames, pins/unpins, and deletes a file with confirmation", async () => {
    let current = makeFile({ id: "lib_1", name: "draft.txt", pinned: false });
    let deleted = false;
    const api = mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/library": () => ({ items: deleted ? [] : [current] }),
      "GET /api/library/usage": () => ({ ...sampleUsage, files: deleted ? 0 : 1 }),
      "PATCH /api/library/:id": (body) => {
        current = { ...current, ...(body as Partial<LibraryFile>) };
        return current;
      },
      "DELETE /api/library/:id": () => {
        deleted = true;
        return { ok: true };
      },
    });

    renderWithProviders(<LibraryPage />);
    expect(await screen.findByText("draft.txt")).toBeTruthy();

    // Pin
    await userEvent.click(screen.getByRole("button", { name: "Actions for draft.txt" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
    expect(await screen.findByText("Pinned")).toBeTruthy();

    // Rename
    await userEvent.click(screen.getByRole("button", { name: "Actions for draft.txt" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const nameInput = screen.getByLabelText("File name");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "final.txt");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByText("final.txt")).toBeTruthy();

    // Delete with confirm
    await userEvent.click(screen.getByRole("button", { name: "Actions for final.txt" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Delete final.txt?");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Your Library is empty")).toBeTruthy();
    expect(api.writes().map((w) => `${w.method} ${w.path}`)).toEqual([
      "PATCH /api/library/lib_1",
      "PATCH /api/library/lib_1",
      "DELETE /api/library/lib_1",
    ]);
  });

  it("opens Send to… dialog, handles folders/subfolders, shows server errors, and displays result path + next hint", async () => {
    const file = makeFile({ id: "lib_ep", name: "Episode 01.mp4", bytes: 42 * 1024 * 1024 });
    let shouldFail = true;
    let lastSendBody: unknown = null;

    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/library": () => ({ items: [file] }),
      "GET /api/library/usage": () => sampleUsage,
      "GET /api/destinations": () => ({ items: [ferrofin, dropbox] }),
      "POST /api/library/:id/send": (body) => {
        lastSendBody = body;
        if (shouldFail) return apiError(409, "exists", "A file with that name already exists at the destination.");
        return {
          destination: "ferrofin",
          path: "shows/Danny Go!/Season 01/Episode 01.mp4",
          bytes: file.bytes,
          next: "Call scan_library for the Shows library so the files appear.",
        };
      },
    });

    renderWithProviders(<LibraryPage />);
    expect(await screen.findByText("Episode 01.mp4")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Send to…" }));
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByLabelText("Destination")).toBeTruthy();

    // Ferrofin has subfolders: true
    expect(within(dialog).getByLabelText("Folder")).toBeTruthy();
    expect(within(dialog).getByLabelText("Subfolder (optional)")).toBeTruthy();

    // Switching to Archive drop (subfolders: false) hides subfolder input
    await userEvent.selectOptions(within(dialog).getByLabelText("Destination"), "archive");
    expect(within(dialog).queryByLabelText("Subfolder (optional)")).toBeNull();

    // Switch back to Ferrofin and fill subfolder
    await userEvent.selectOptions(within(dialog).getByLabelText("Destination"), "ferrofin");
    await userEvent.selectOptions(within(dialog).getByLabelText("Folder"), "shows");
    await userEvent.type(within(dialog).getByLabelText("Subfolder (optional)"), "Danny Go!/Season 01");

    // First submit returns 409 exists error sentence
    await userEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    expect(await within(dialog).findByRole("alert")).toHaveProperty(
      "textContent",
      "A file with that name already exists at the destination.",
    );

    // Retry succeeds and shows path + next hint
    shouldFail = false;
    await userEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    expect(await within(dialog).findByLabelText("Destination path")).toHaveProperty(
      "textContent",
      "shows/Danny Go!/Season 01/Episode 01.mp4",
    );
    expect(within(dialog).getByText("Call scan_library for the Shows library so the files appear.")).toBeTruthy();
    expect(lastSendBody).toEqual({
      destination: "ferrofin",
      folder: "shows/Danny Go!/Season 01",
      name: "Episode 01.mp4",
    });
  });

  it("refreshes when a library.changed live event arrives", async () => {
    let items: LibraryFile[] = [makeFile({ id: "lib_1", name: "first.txt" })];
    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/library": () => ({ items }),
      "GET /api/library/usage": () => ({ ...sampleUsage, files: items.length }),
    });

    renderWithProviders(<LibraryPage />);
    expect(await screen.findByText("first.txt")).toBeTruthy();

    items = [makeFile({ id: "lib_2", name: "bot-saved.csv" }), ...items];
    act(() => {
      dispatchWorkspaceEvent({ type: "library.changed", ownerId: "u_1", fileId: "lib_2" });
    });

    expect(await screen.findByText("bot-saved.csv")).toBeTruthy();
  });

  it("renders mobile cards on narrow viewports", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: false,
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
          onchange: null,
        }) as unknown as MediaQueryList,
    );

    mockApi({
      "GET /api/bots": () => ({ items: [atlas] }),
      "GET /api/library": () => ({ items: [makeFile({ id: "lib_m", name: "mobile-doc.pdf" })] }),
      "GET /api/library/usage": () => sampleUsage,
    });

    renderWithProviders(<LibraryPage />);
    const list = await screen.findByRole("list", { name: "Library files" });
    expect(within(list).getByText("mobile-doc.pdf")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
