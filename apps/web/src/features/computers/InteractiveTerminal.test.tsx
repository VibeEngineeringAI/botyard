import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Computer } from "@botyard/core";
import { getFetch, setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { TerminalPanel } from "./InteractiveTerminal.tsx";

vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    loadAddon() {}
    open() {}
    onData() {}
    onResize() {}
    focus() {}
    dispose() {}
    write(_: Uint8Array, done: () => void) { done(); }
  },
}));

const original = getFetch();
afterEach(() => {
  setFetch(original);
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it("opens only on request, sends interrupt, reattaches after switching modes and ends the same shell", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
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
  await waitFor(() => expect(calls).toContainEqual({ action: "input", id: "same", data: "\x03" }));
  await user.click(screen.getByRole("button", { name: "Run once" }));
  expect(screen.getByText("One command")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Interactive" }));
  await user.click(await screen.findByRole("button", { name: "End shell" }));
  expect(await screen.findByRole("button", { name: "Start shell" })).toBeTruthy();
  expect(calls.filter(c => c.action === "open")).toHaveLength(1);
  expect(calls).toContainEqual({ action: "close", id: "same" });
});
