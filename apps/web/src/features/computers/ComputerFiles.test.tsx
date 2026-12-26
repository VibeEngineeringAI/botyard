import { act, fireEvent, screen, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Computer } from "@botyard/core";
import { getFetch, setFetch } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ComputerFiles } from "./ComputerFiles.tsx";
import { createFolderCommand, deleteCommand, listCommand, PREVIEW_BYTES, readCommand, renameCommand } from "./guestFiles.ts";
import { apiError, fakeApi } from "./testApi.ts";

const computer = { id: "cmp_a", botId: "b", name: "atlas-01", state: "idle", leases: [] } as unknown as Computer;
const EXEC = "POST /api/computers/cmp_a/exec";
const ok = (stdout = "") => ({ stdout, stderr: "", exitCode: 0, timedOut: false });
const exit = (exitCode: number, stderr = "") => ({ stdout: "", stderr, exitCode, timedOut: false });

const MODE = { folder: "41ed", file: "81a4" } as const;
function listing(path: string, items: [keyof typeof MODE, string, number?][], total = items.length) {
  const stats = items.map(([kind, name, size = 0]) => `${MODE[kind]} ${size} 1700000000 ${name}/\n`).join("");
  return ok(`botyard-files:${path}\0${total}\0${items.length}\0\0${stats}\0`);
}
const file = (text: string, size = new TextEncoder().encode(text).length) => ok(`botyard-files:${size} 1\0${btoa(text)}\n\0`);

/** Answers each command from `answers`; one that is not there fails the way an unknown command would. */
function serve(answers: Record<string, unknown>) {
  const api = fakeApi({
    [EXEC]: (req: { body: unknown }) => {
      const answer = answers[(req.body as { command: string }).command];
      return typeof answer === "function" ? answer() : (answer ?? exit(1, "unexpected command"));
    },
  });
  return { answers, commands: () => api.calls.map((c) => (c.body as { command: string }).command) };
}
const home = listing("/home/bot", [["folder", "work"], ["file", "notes.txt", 5], ["file", ".env", 3]]);

afterEach(() => {
  vi.restoreAllMocks();
  setFetch((...a) => globalThis.fetch(...a));
});

async function choose(user: ReturnType<typeof userEvent.setup>, trigger: string, item: string) {
  await user.click(screen.getByRole("button", { name: trigger }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

describe("ComputerFiles", () => {
  it("opens the home folder, goes into folders, and back up by the path", async () => {
    const user = userEvent.setup();
    const { commands } = serve({
      [listCommand(null)]: home,
      [listCommand("/home/bot/work")]: listing("/home/bot/work", []),
      [listCommand("/home")]: listing("/home", [["folder", "bot"]]),
    });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await user.click(await screen.findByRole("button", { name: /^work/ }));
    expect(await screen.findByText("This folder is empty")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Files on atlas-01" }));
    await user.click(within(screen.getByRole("navigation", { name: "Folder path" })).getByRole("button", { name: "home" }));
    expect(await screen.findByRole("button", { name: /^bot/ })).toBeTruthy();
    expect(commands()).toEqual([listCommand(null), listCommand("/home/bot/work"), listCommand("/home")]);
  });

  it("goes up from the resolved folder even with a long path and stops at the root", async () => {
    const user = userEvent.setup();
    const name = "very long workspace ".repeat(8) + "drafts";
    const { commands } = serve({
      [listCommand(null)]: home,
      [listCommand("/home/bot/work")]: listing(`/projects/${name}`, []),
      [listCommand("/projects")]: listing("/projects", [["folder", name]]),
      [listCommand("/")]: listing("/", [["folder", "projects"]]),
    });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await user.click(await screen.findByRole("button", { name: /^work/ }));
    const up = screen.getByRole("button", { name: "Up one folder" });
    expect((await screen.findByRole("button", { name })).getAttribute("aria-current")).toBe("location");
    await user.click(up);
    await screen.findByRole("button", { name: /drafts \(folder\)/ });
    await user.click(up);
    await screen.findByRole("button", { name: /^projects \(folder\)/ });
    expect(up).toHaveProperty("disabled", true);
    expect(commands()).toEqual([listCommand(null), listCommand("/home/bot/work"), listCommand("/projects"), listCommand("/")]);
  });

  it("finds loaded entries without running commands, keeps the filter through a preview and clears it on navigation", async () => {
    const user = userEvent.setup();
    const { commands } = serve({
      [listCommand(null)]: home,
      [readCommand("/home/bot/notes.txt", 0, PREVIEW_BYTES)]: file("hello"),
      [listCommand("/home/bot/work")]: listing("/home/bot/work", [["file", "report.txt"]]),
    });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    const find = screen.getByRole("button", { name: "Find in folder" });
    await user.click(find);
    const search = screen.getByRole("searchbox", { name: "Find in folder" });
    expect(document.activeElement).toBe(search);
    await user.type(search, "NoTe");
    expect(screen.queryByRole("button", { name: /^work/ })).toBeNull();
    expect(commands()).toEqual([listCommand(null)]);
    await user.click(screen.getByRole("button", { name: /^notes\.txt/ }));
    await screen.findByLabelText("Contents of notes.txt");
    await user.click(screen.getByRole("button", { name: "Back to folder" }));
    expect(search).toHaveProperty("value", "NoTe");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^notes\.txt/ }));
    await user.clear(search);
    await user.type(search, "work");
    await user.click(screen.getByRole("button", { name: /^work/ }));
    expect(await screen.findByRole("button", { name: /^report\.txt/ })).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(commands()).toHaveLength(3);
  });

  it("respects hidden files in search and returns focus to Find on Escape", async () => {
    const user = userEvent.setup();
    const { commands } = serve({ [listCommand(null)]: home });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    const find = screen.getByRole("button", { name: "Find in folder" });
    await user.click(find);
    await user.keyboard(".env");
    expect(screen.getByText("Only hidden items match.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^\.env/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show hidden files" }));
    expect(screen.getByRole("button", { name: /^\.env/ })).toBeTruthy();
    await user.type(screen.getByRole("searchbox"), "missing");
    expect(screen.getByText("No matching files or folders")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(find);
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByRole("button", { name: /^work/ })).toBeTruthy();
    expect(commands()).toEqual([listCommand(null)]);
  });

  it("previews text as text, and returns focus to the file", async () => {
    const user = userEvent.setup();
    const markup = "<b>hi</b>";
    serve({ [listCommand(null)]: home, [readCommand("/home/bot/notes.txt", 0, PREVIEW_BYTES)]: file(markup, 900_000) });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await user.click(await screen.findByRole("button", { name: /^notes\.txt/ }));
    expect((await screen.findByLabelText("Contents of notes.txt")).textContent).toBe(markup);
    expect(screen.getByText("Showing the beginning of the file.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to folder" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^notes\.txt/ }));
  });

  it("says when a file has no text to show", async () => {
    const user = userEvent.setup();
    serve({ [listCommand(null)]: home, [readCommand("/home/bot/notes.txt", 0, PREVIEW_BYTES)]: file("\0\x01") });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await user.click(await screen.findByRole("button", { name: /^notes\.txt/ }));
    expect(await screen.findByText("No preview")).toBeTruthy();
  });

  it("preserves the full name of a file in its actions, preview and focused row", async () => {
    const user = userEvent.setup();
    const name = "project_archive_".repeat(12) + "final.txt";
    serve({
      [listCommand(null)]: listing("/home/bot", [["file", name, 5]]),
      [readCommand(`/home/bot/${name}`, 0, PREVIEW_BYTES)]: file("hello"),
    });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: `Actions for ${name}` });
    const row = () => screen.getByRole("button", { name: new RegExp(`^${name}`) });
    await user.click(row());
    await screen.findByLabelText(`Contents of ${name}`);
    expect(screen.getByRole("heading", { name }).textContent).toBe(name);
    await user.click(screen.getByRole("button", { name: "Back to folder" }));
    expect(document.activeElement).toBe(row());
  });

  it("shows hidden files on request, and says when a folder has more than it lists", async () => {
    const user = userEvent.setup();
    serve({ [listCommand(null)]: listing("/home/bot", [["file", ".env", 3]], 1234) });
    renderWithProviders(<ComputerFiles computer={computer} />);
    expect(await screen.findByText("Only hidden files here")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("1,234 items");
    await user.click(screen.getByRole("button", { name: "Show hidden files" }));
    expect(screen.getByRole("button", { name: /^\.env/ })).toBeTruthy();
  });

  it("creates a folder, checks its name first, and lists again", async () => {
    const user = userEvent.setup();
    const { answers, commands } = serve({ [listCommand(null)]: home });
    const made = createFolderCommand("/home/bot/it's new");
    answers[made] = () => {
      answers[listCommand(null)] = listing("/home/bot", [["folder", "it's new"]]);
      return ok();
    };
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    await choose(user, "Folder actions", "New folder…");
    const name = await screen.findByLabelText("Name");
    await user.type(name, "a/b{Enter}");
    expect(screen.getByText("A name can't contain /.")).toBeTruthy();
    await user.clear(name);
    await user.type(name, "it's new{Enter}");
    expect(await screen.findByRole("button", { name: /^it's new/ })).toBeTruthy();
    expect(commands()).toEqual([listCommand(null), made, listCommand(null)]);
  });

  it("keeps the rename dialog open with the reason when the name is taken", async () => {
    const user = userEvent.setup();
    serve({ [listCommand(null)]: home, [renameCommand("/home/bot/notes.txt", "/home/bot/work")]: exit(41) });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^notes\.txt/ });
    await choose(user, "Actions for notes.txt", "Rename…");
    const name = await screen.findByLabelText("New name");
    await user.clear(name);
    await user.type(name, "work{Enter}");
    expect(await screen.findByText("Something with that name already exists.")).toBeTruthy();
  });

  it("deletes only after a confirmation that names the full path", async () => {
    const user = userEvent.setup();
    const remove = deleteCommand("/home/bot/notes.txt", "file");
    const { commands } = serve({ [listCommand(null)]: home, [remove]: ok() });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^notes\.txt/ });
    await choose(user, "Actions for notes.txt", "Delete…");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("/home/bot/notes.txt")).toBeTruthy();
    expect(commands()).not.toContain(remove);
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted notes.txt.")).toBeTruthy();
    expect(commands()).toContain(remove);
  });

  it("offers no changes in system folders, reached by typing a path", async () => {
    const user = userEvent.setup();
    serve({ [listCommand(null)]: home, [listCommand("/etc/apk")]: listing("/etc/apk", [["file", "world", 9]]) });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    await choose(user, "Folder actions", "Go to folder…");
    const path = await screen.findByLabelText("Folder path", { selector: "input" });
    await user.clear(path);
    await user.type(path, "etc{Enter}");
    expect(screen.getByText("Enter a full path, starting with /.")).toBeTruthy();
    await user.clear(path);
    await user.type(path, "/etc//ssh/../apk/{Enter}");
    await screen.findByRole("button", { name: /^world/ });
    expect(screen.getByRole("button", { name: /Upload files/ })).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("button", { name: "Actions for world" }));
    expect(screen.getByRole("menuitem", { name: "Delete…" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("menuitem", { name: "Rename…" })).toHaveProperty("disabled", true);
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Folder actions" }));
    expect(screen.getByRole("menuitem", { name: "New folder…" })).toHaveProperty("disabled", true);
  });

  it("downloads a file under its own name", async () => {
    const user = userEvent.setup();
    const saved: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    fakeApi({ [EXEC]: (req: { body: unknown }) => ((req.body as { command: string }).command === listCommand(null) ? home : file("hello")) });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^notes\.txt/ });
    await choose(user, "Actions for notes.txt", "Download");
    await vi.waitFor(() => expect(saved).toEqual(["notes.txt"]));
  });

  it("shows the server's reason and tries again on request", async () => {
    const user = userEvent.setup();
    const { answers } = serve({ [listCommand(null)]: () => apiError(429, "too_many_commands", "You already have 2 commands running.") });
    renderWithProviders(<ComputerFiles computer={computer} />);
    expect(await screen.findByText("You already have 2 commands running.")).toBeTruthy();
    answers[listCommand(null)] = home;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /^work/ })).toBeTruthy();
  });

  it("sends nothing to a computer that isn't running, or when the window gets focus", async () => {
    const { commands } = serve({ [listCommand(null)]: home });
    const { unmount } = renderWithProviders(<ComputerFiles computer={{ ...computer, state: "stopping" }} />);
    expect(await screen.findByText("Files aren't available")).toBeTruthy();
    expect(commands()).toHaveLength(0);
    unmount();
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(commands()).toHaveLength(1);
  });

  /** Every command succeeds; `kinds` tells what the upload sent, in order. */
  function serveUploads(onCommand?: (kind: string) => unknown) {
    const kinds: string[] = [];
    fakeApi({
      [EXEC]: (req: { body: unknown }) => {
        const { command } = req.body as { command: string };
        if (command === listCommand(null)) return home;
        const kind = command.includes("mkdir") ? "begin" : command.includes("base64 -d") ? "piece" : command.includes("ln -T") ? "publish" : "discard";
        kinds.push(kind);
        return onCommand?.(kind) ?? ok();
      },
    });
    return kinds;
  }
  const picker = () => screen.getByLabelText<HTMLInputElement>("Files to upload");

  it("uploads the chosen files, says which ones failed and why, and lists again", async () => {
    const user = userEvent.setup();
    let begun = 0;
    const kinds = serveUploads((kind) => (kind === "begin" && ++begun === 2 ? exit(41) : undefined));
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    await user.upload(picker(), [new File(["a"], "a.txt"), new File(["b"], "notes.txt"), Object.defineProperty(new File([], "big.bin"), "size", { value: 257 * 1024 * 1024 })]);
    expect(await screen.findByText("Uploaded a.txt.")).toBeTruthy();
    expect(screen.getByText("Couldn't upload notes.txt. Something with that name already exists.")).toBeTruthy();
    expect(screen.getByText(/Couldn't upload big\.bin\. It is over 256 MiB/)).toBeTruthy();
    expect(kinds).toEqual(["begin", "piece", "publish", "begin"]);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("takes files dropped on it", async () => {
    const kinds = serveUploads();
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    const region = screen.getByRole("region", { name: "Files on atlas-01" });
    const dataTransfer = { types: ["Files"], files: [new File(["a"], "a.txt")], dropEffect: "" };
    expect(fireEvent.dragOver(region, { dataTransfer })).toBe(false);
    expect(fireEvent.drop(region, { dataTransfer })).toBe(false);
    expect(await screen.findByText("Uploaded a.txt.")).toBeTruthy();
    expect(kinds).toEqual(["begin", "piece", "publish"]);
  });

  it("pauses and resumes a multi-file batch at the first unacknowledged byte", async () => {
    const user = userEvent.setup();
    const smallFileCommands = serveUploads();
    const original = getFetch();
    const writes: number[] = [];
    const actions: string[] = [];
    const size = 65536;
    setFetch(async (url, init) => {
      if (!String(url).includes("/workspace")) return original(url, init);
      if (init?.body instanceof Blob) {
        const offset = Number(String(url).split("/").pop());
        writes.push(offset);
        if (writes.length === 2) return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
        return Response.json({ offset: offset + init.body.size });
      }
      const { action } = JSON.parse(String(init?.body));
      actions.push(action);
      if (action === "status") return Response.json({ offset: 32768, state: "uploading", size, path: "/home/bot/first.bin" });
      return Response.json({ id: "batch" });
    });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    await user.upload(picker(), [new File([new Uint8Array(size)], "first.bin"), new File(["b"], "second.txt")]);
    await vi.waitFor(() => expect(writes).toEqual([0, 32768]));
    await user.click(screen.getByRole("button", { name: "Pause" }));
    expect(await screen.findByText("Upload paused.")).toBeTruthy();
    expect(screen.getByText("first.bin")).toBeTruthy();
    expect(screen.getByText("32 KiB sent")).toBeTruthy();
    expect(smallFileCommands).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Resume" }));
    expect(await screen.findByText("Uploaded 2 files.")).toBeTruthy();
    expect(writes).toEqual([0, 32768, 32768]);
    expect(actions).toEqual(["upload", "status", "finish"]);
    expect(smallFileCommands).toEqual(["begin", "piece", "publish"]);
  });

  it("cancels an upload, and cleans up", async () => {
    const user = userEvent.setup();
    const kinds = serveUploads();
    const answer = getFetch();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    setFetch(async (...args) => {
      const response = await answer(...args);
      if (kinds.at(-1) === "piece") await held;
      return response;
    });
    renderWithProviders(<ComputerFiles computer={computer} />);
    await screen.findByRole("button", { name: /^work/ });
    await user.upload(picker(), new File(["a"], "a.txt"));
    expect(await screen.findByRole("progressbar", { name: "Uploading a.txt" })).toBeTruthy();
    await vi.waitFor(() => expect(kinds).toContain("piece"));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Cancelling…")).toBeTruthy();
    release();
    await vi.waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    expect(kinds).toEqual(["begin", "piece", "discard"]);
    expect(screen.queryByText(/Uploaded|Couldn't/)).toBeNull();
  });

  it("does not start a stopped computer again to go on with an upload", async () => {
    const user = userEvent.setup();
    const client = new QueryClient();
    const kinds = serveUploads((kind) => {
      if (kind === "begin") client.setQueryData(qk.computers.list, { items: [{ ...computer, state: "stopped" }] });
      return undefined;
    });
    renderWithProviders(<ComputerFiles computer={computer} />, client);
    await screen.findByRole("button", { name: /^work/ });
    await user.upload(picker(), new File(["a"], "a.txt"));
    expect(await screen.findByText(/The computer was stopped before this finished/)).toBeTruthy();
    expect(kinds).toEqual(["begin"]);
  });
});
