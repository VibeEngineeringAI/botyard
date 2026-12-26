import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Computer } from "@botyard/core";
import { getFetch, setFetch } from "../../lib/api.ts";
import { beginSession } from "../../lib/session.ts";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { TerminalPanel } from "./InteractiveTerminal.tsx";

const terminal = vi.hoisted(() => ({
  input: (_data: string) => {},
  modes: { applicationCursorKeysMode: false },
  writes: [] as string[],
  opened: vi.fn(),
  disposed: vi.fn(),
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    modes = terminal.modes;
    textarea = document.createElement("textarea");
    loadAddon() {}
    open(host: HTMLElement) {
      terminal.opened();
      this.textarea.setAttribute("aria-label", "Terminal input");
      host.append(this.textarea);
    }
    onData(callback: (data: string) => void) { terminal.input = callback; }
    onResize() {}
    input(data: string) { terminal.input(data); }
    focus() { this.textarea.focus(); }
    blur() { this.textarea.blur(); }
    dispose() { this.textarea.remove(); terminal.disposed(); }
    write(bytes: Uint8Array, done: () => void) { terminal.writes.push(new TextDecoder().decode(bytes)); done(); }
  },
}));

const original = getFetch();
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  terminal.writes.length = 0;
  terminal.modes.applicationCursorKeysMode = false;
  terminal.opened.mockClear();
  terminal.disposed.mockClear();
});
afterEach(() => {
  cleanup();
  beginSession();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setFetch(original);
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it("opens only on request, sends interrupt, reattaches after switching modes and ends the same shell", async () => {
  const user = userEvent.setup();
  const calls: { action: string; id?: string; data?: string }[] = [];
  setFetch(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (body.action === "read") {
      if (!body.cursor) return Response.json({ cursor: 1, data: "JA==", ended: false });
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    }
    return Response.json({ id: "same" });
  });
  const computer = { id: "terminal-test", provider: "unkernel" } as Computer;
  renderWithProviders(<TerminalPanel computer={computer} inline>One command</TerminalPanel>);
  expect(calls).toHaveLength(0);
  await user.click(await screen.findByRole("button", { name: "Start shell" }));
  await user.click(await screen.findByRole("button", { name: "Ctrl+C" }));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Terminal input" }));
  expect(screen.queryByRole("group", { name: "Terminal keys" })).toBeNull();
  await waitFor(() => expect(calls).toContainEqual({ action: "input", id: "same", data: "\x03" }));
  await user.click(screen.getByRole("button", { name: "Run once" }));
  expect(screen.getByText("One command")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Interactive" }));
  await user.click(await screen.findByRole("button", { name: "End shell" }));
  expect(await screen.findByRole("button", { name: "Start shell" })).toBeTruthy();
  expect(calls.filter(c => c.action === "open")).toHaveLength(1);
  expect(calls).toContainEqual({ action: "close", id: "same" });
});

type Message = { action: string; id?: string; cursor?: number; data?: string };
const computer = { id: "terminal-test", provider: "unkernel" } as Computer;
const panel = <TerminalPanel computer={computer} inline>One command</TerminalPanel>;
const output = (cursor: number, data: string) => Response.json({ cursor, data: btoa(data), ended: false });
const unavailable = () => Response.json({ error: { code: "down", message: "Try again." } }, { status: 503 });

function serve(reply: (body: Message) => Response | Promise<Response> | undefined) {
  const calls: Message[] = [];
  setFetch(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    const answer = reply(body);
    if (answer) return answer;
    if (body.action === "read") {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    }
    return Response.json({ id: "same" });
  });
  return calls;
}

async function start() {
  const ui = renderWithProviders(panel);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Start shell" }));
  return { ...ui, user };
}

function touchScreen() {
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query =>
    Object.defineProperty(match(query), "matches", { value: query === "(hover: none) and (pointer: coarse)" }));
}

it("controls the phone keyboard explicitly and keeps focus stable across terminal shortcuts", async () => {
  touchScreen();
  const calls = serve(() => undefined);
  const { user } = await start();
  const show = await screen.findByRole("button", { name: "Show keyboard" });
  const input = screen.getByRole("textbox", { name: "Terminal input" });
  expect(document.activeElement).not.toBe(input);
  await user.click(screen.getByRole("button", { name: "Up arrow" }));
  expect(document.activeElement).not.toBe(input);
  await user.click(show);
  expect(document.activeElement).toBe(input);
  for (const name of ["Left arrow", "Right arrow", "Down arrow", "Esc", "Tab", "Ctrl+C"]) {
    await user.click(screen.getByRole("button", { name }));
    expect(document.activeElement).toBe(input);
  }
  await user.click(screen.getByRole("button", { name: "Hide keyboard" }));
  expect(document.activeElement).not.toBe(input);
  terminal.modes.applicationCursorKeysMode = true;
  await user.click(screen.getByRole("button", { name: "Left arrow" }));
  expect(document.activeElement).not.toBe(input);
  await waitFor(() => expect(calls.filter(c => c.action === "input").map(c => c.data).join(""))
    .toBe("\x1b[A\x1b[D\x1b[C\x1b[B\x1b\t\x03\x1bOD"));
  expect(calls.filter(c => c.action === "open")).toHaveLength(1);
});

it("offers phone keys only while live and restores the shell without automatically opening the keyboard", async () => {
  touchScreen();
  const calls = serve(body => body.action === "read" && !body.cursor ? output(1, "$") : undefined);
  const { user } = await start();
  await user.click(await screen.findByRole("button", { name: "Show keyboard" }));
  await user.click(screen.getByRole("button", { name: "Run once" }));
  await user.click(screen.getByRole("button", { name: "Interactive" }));
  await screen.findByRole("group", { name: "Terminal keys" });
  expect(document.activeElement).not.toBe(screen.getByRole("textbox", { name: "Terminal input" }));
  expect(calls.filter(c => c.action === "open")).toHaveLength(1);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  act(() => window.dispatchEvent(new Event("offline")));
  await screen.findByText("Offline");
  expect(screen.queryByRole("group", { name: "Terminal keys" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Show keyboard" })).toBeNull();
});

it("automatically continues from the last rendered cursor without duplicating output or opening a shell", async () => {
  let reads = 0;
  const calls = serve(body => {
    if (body.action !== "read") return;
    reads++;
    if (reads === 1) return output(5, "hello");
    if (reads === 2) return unavailable();
    if (reads === 3) return output(11, " world");
  });
  await start();
  expect(await screen.findByText("Reconnecting")).toBeTruthy();
  await waitFor(() => expect(terminal.writes.join("")).toBe("hello world"), { timeout: 3000 });
  expect(screen.getByText("Live")).toBeTruthy();
  expect(terminal.opened).toHaveBeenCalledTimes(1);
  expect(calls.filter(c => c.action === "open")).toHaveLength(1);
  expect(calls.filter(c => c.action === "read").map(c => c.cursor)).toEqual([0, 5, 5, 11]);
  expect(calls).toContainEqual({ action: "resize", id: "same", rows: 24, cols: 80 });
});

it("does not resend an uncertain keystroke or the rest of a paste after a write disconnects", async () => {
  let failOnce = true;
  const calls = serve(body => {
    if (body.action === "input" && failOnce) {
      failOnce = false;
      throw new TypeError("Network unreachable");
    }
  });
  await start();
  await screen.findByText("Live");
  act(() => terminal.input("a".repeat(4100)));
  expect(await screen.findByText(/Some input may not have reached/)).toBeTruthy();
  expect(await screen.findByText("Live", {}, { timeout: 3000 })).toBeTruthy();
  act(() => terminal.input("b"));
  await waitFor(() => expect(calls.filter(c => c.action === "input").map(c => c.data)).toEqual(["a".repeat(4096), "b"]));
  expect(calls.filter(c => c.action === "open")).toHaveLength(1);
});

it("stays paused offline and while hidden, then resumes the existing session when visible", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const calls = serve(() => undefined);
  await start();
  await screen.findByText("Live");
  online.mockReturnValue(false);
  act(() => window.dispatchEvent(new Event("offline")));
  await screen.findByText("Offline");
  visibility.mockReturnValue("hidden");
  online.mockReturnValue(true);
  act(() => window.dispatchEvent(new Event("online")));
  await screen.findByText("Reconnecting");
  expect(calls.filter(c => c.action === "read")).toHaveLength(1);
  visibility.mockReturnValue("visible");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await screen.findByText("Live");
  expect(calls.filter(c => c.action === "read")).toHaveLength(2);
  expect(calls.filter(c => c.action === "open")).toHaveLength(1);
});

it("forgets expired sessions and requires an explicit new shell", async () => {
  const calls = serve(body => body.action === "read" ? Response.json({}, { status: 404 }) : undefined);
  await start();
  await screen.findByRole("button", { name: "Start new shell" });
  expect(screen.getByRole("alert").textContent).toContain("expired");
  act(() => window.dispatchEvent(new Event("online")));
  expect(calls.map(c => c.action)).toEqual(["open", "read"]);
});

it("cancels a scheduled reconnect on End shell", async () => {
  const calls = serve(body => body.action === "read" ? unavailable() : undefined);
  const { user } = await start();
  await screen.findByText("Reconnecting");
  await user.click(screen.getByRole("button", { name: "End shell" }));
  await screen.findByRole("button", { name: "Start shell" });
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(calls.map(c => c.action)).toEqual(["open", "read", "close"]);
});

it("stops after bounded retries, allows a manual reconnect, and disposes the old terminal", async () => {
  const calls = serve(body => body.action === "read" ? unavailable() : undefined);
  const { unmount } = await start();
  await screen.findByText("Reconnecting");
  vi.useFakeTimers();
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(32000); });
  expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  expect(calls.filter(c => c.action === "read")).toHaveLength(7);
  unmount();
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(calls.filter(c => c.action === "read")).toHaveLength(7);
  expect(terminal.disposed).toHaveBeenCalledTimes(1);
});

it("recovers a refresh by viewer and computer, clears saved references on account changes", async () => {
  const storageKey = "botyard:terminal:" + JSON.stringify(["", testAdmin.id, computer.id]);
  beginSession();
  sessionStorage.setItem(storageKey, "saved");
  const calls = serve(body => body.action === "read" && body.cursor === 0 ? output(1, "$") : undefined);
  renderWithProviders(panel);
  await screen.findByText("Live");
  expect(calls[0]).toEqual({ action: "resize", id: "saved", cols: 80, rows: 24 });
  expect(calls.filter(c => c.action === "open")).toHaveLength(0);
  act(() => beginSession());
  expect(await screen.findByRole("button", { name: "Start shell" })).toBeTruthy();
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});

it("does not create another shell if the first open response is lost", async () => {
  const calls = serve(body => body.action === "open" ? unavailable() : undefined);
  await start();
  await screen.findByRole("button", { name: "Start new shell" });
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(calls.map(c => c.action)).toEqual(["open"]);
});

it("unsubscribes from the next online event when the panel is unmounted during recovery", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const calls = serve(() => undefined);
  const { unmount } = await start();
  await screen.findByText("Live");
  online.mockReturnValue(false);
  act(() => window.dispatchEvent(new Event("offline")));
  await screen.findByText("Offline");
  unmount();
  online.mockReturnValue(true);
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(calls.map(c => c.action)).toEqual(["open", "read"]);
  expect(terminal.disposed).toHaveBeenCalledTimes(1);
});

it("groups keystrokes waiting behind an in-flight write, preserving their order", async () => {
  let release!: () => void;
  const pending = new Promise<Response>(resolve => { release = () => resolve(Response.json({ ok: true })); });
  const calls = serve(message => message.action === "input" && message.data === "a" ? pending : undefined);
  await start();
  await screen.findByText("Live");
  act(() => terminal.input("a"));
  await waitFor(() => expect(calls.some(c => c.data === "a")).toBe(true));
  act(() => {
    terminal.input("b");
    terminal.input("c");
    terminal.input("\r");
  });
  release();
  await waitFor(() => expect(calls.filter(c => c.action === "input").map(c => c.data)).toEqual(["a", "bc\r"]));
});
