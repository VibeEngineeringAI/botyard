import { EventEmitter } from "node:events";
import type { BrowserWindow, MessageBoxReturnValue } from "electron";
import { expect, it, vi } from "vitest";
import { confirmUnsavedClose, discardPrompt } from "./unload.ts";

// Plays Electron's order: before-quit, then the window's "close", then the page's beforeunload, and
// "will-prevent-unload" when the page refuses. Unless a listener prevents that event, the close is cancelled.
// Preventing "close" stops the close before the page is asked.
function setup(dirty = true) {
  const contents = new EventEmitter();
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    destroyed: false,
    minimized: false,
    isMinimized() { return this.minimized; },
    restore() { this.minimized = false; },
    isDestroyed() { return this.destroyed; },
    close() {
      if (this.destroyed) return;
      let stopped = false;
      window.emit("close", { preventDefault: () => { stopped = true; } });
      if (stopped) return;
      if (dirty) {
        let allowed = false;
        contents.emit("will-prevent-unload", { preventDefault: () => { allowed = true; } });
        if (!allowed) return;
      }
      this.destroyed = true;
      window.emit("closed");
      host.quitting = false;
    },
  });
  const host = Object.assign(new EventEmitter(), {
    quitting: false,
    quits: 0,
    quit() {
      this.quits++;
      this.quitting = true;
      host.emit("before-quit");
      window.close();
    },
  });
  const answers: ((response: number) => void)[] = [];
  const ask = vi.fn(() => new Promise<MessageBoxReturnValue>(resolve => {
    answers.push(response => resolve({ response, checkboxChecked: false }));
  }));
  confirmUnsavedClose(window as unknown as BrowserWindow, host, ask);
  const answer = async (response: number) => {
    answers.shift()!(response);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { window, host, ask, answer };
}

it("closes a saved editor directly without asking", () => {
  const { window, ask } = setup(false);
  window.close();
  expect(window.destroyed).toBe(true);
  expect(ask).not.toHaveBeenCalled();
});

it("asks once with Keep editing as the default, and closes on Discard", async () => {
  const { window, ask, answer } = setup();
  window.close();
  expect(window.destroyed).toBe(false);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0]).toEqual([window, discardPrompt]);
  expect(discardPrompt.buttons).toEqual(["Keep editing", "Discard changes"]);
  expect(discardPrompt.cancelId).toBe(0);
  expect(discardPrompt.defaultId).toBe(0);
  await answer(1);
  expect(window.destroyed).toBe(true);
});

it("brings back a minimized window before asking", () => {
  const { window, host, ask } = setup();
  window.minimized = true;
  host.quit();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(window.minimized).toBe(false);
});

it("does not stack dialogs when close is pressed again while asking", async () => {
  const { window, ask, answer } = setup();
  window.close();
  window.close();
  window.close();
  expect(ask).toHaveBeenCalledTimes(1);
  await answer(1);
  expect(window.destroyed).toBe(true);
});

it("does not reopen the dialog for a close still in flight when Keep editing is chosen", async () => {
  const { window, ask, answer } = setup();
  window.close();
  const late = { preventDefault: vi.fn() };
  window.emit("close", late); // a second close whose beforeunload has not come back yet
  expect(late.preventDefault).toHaveBeenCalled();
  await answer(0);
  window.webContents.emit("will-prevent-unload", { preventDefault: vi.fn() });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(window.destroyed).toBe(false);
});

it("keeps the window and its changes on Keep editing, and asks again on the next close", async () => {
  const { window, ask, answer } = setup();
  window.close();
  window.close();
  await answer(0);
  expect(window.destroyed).toBe(false);
  window.close();
  expect(ask).toHaveBeenCalledTimes(2);
  await answer(0);
  expect(window.destroyed).toBe(false);
});

it("finishes the quit on Discard during quit", async () => {
  const { window, host, answer } = setup();
  host.quit();
  expect(window.destroyed).toBe(false);
  await answer(1);
  expect(host.quits).toBe(2);
  expect(window.destroyed).toBe(true);
});

it("quits when a quit arrives while a close is being asked about", async () => {
  const { window, host, ask, answer } = setup();
  window.close();
  host.quit();
  expect(ask).toHaveBeenCalledTimes(1);
  await answer(1);
  expect(host.quits).toBe(2);
  expect(window.destroyed).toBe(true);
});

it("forgets a quit the user cancelled, so a later close only closes", async () => {
  const { window, host, answer } = setup();
  host.quit();
  await answer(0);
  window.close();
  await answer(1);
  expect(host.quits).toBe(1);
  expect(window.destroyed).toBe(true);
});

it("leaves other unloads, such as a reload, to Chromium", () => {
  const { window, ask } = setup();
  const event = { preventDefault: vi.fn() };
  window.webContents.emit("will-prevent-unload", event);
  expect(ask).not.toHaveBeenCalled();
  expect(event.preventDefault).not.toHaveBeenCalled();
});

it("does nothing when the window is gone before the answer arrives", async () => {
  const { window, host, answer } = setup();
  window.close();
  window.destroyed = true;
  await answer(1);
  expect(host.quits).toBe(0);
});

it("stops listening for quit once the window is closed", () => {
  const { window, host } = setup(false);
  expect(host.listenerCount("before-quit")).toBe(1);
  window.close();
  expect(host.listenerCount("before-quit")).toBe(0);
});
