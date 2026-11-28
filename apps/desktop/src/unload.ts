import type { BrowserWindow, Event, MessageBoxOptions, MessageBoxReturnValue } from "electron";

export type Ask = (window: BrowserWindow, options: MessageBoxOptions) => Promise<MessageBoxReturnValue>;

export interface QuitHost {
  on(event: "before-quit", listener: () => void): unknown;
  removeListener(event: "before-quit", listener: () => void): unknown;
  quit(): void;
}

const KEEP = 0;
const DISCARD = 1;

export const discardPrompt: MessageBoxOptions = {
  type: "warning",
  title: "Unsaved changes",
  message: "Leave without saving?",
  detail: "Your unsaved changes will be lost.",
  buttons: ["Keep editing", "Discard changes"],
  defaultId: KEEP,
  cancelId: KEEP,
  noLink: true,
};

/**
 * The web client's editors refuse to unload while they have unsaved changes. Chromium then cancels
 * the close and Electron shows nothing, so the window just stays open. Ask here, for window close
 * and app quit only; other unloads (reload, a deep link) keep Chromium's default of staying put.
 */
export function confirmUnsavedClose(window: BrowserWindow, host: QuitHost, ask: Ask): void {
  let quitting = false;
  // The close or quit that is waiting on the renderer's beforeunload.
  let pending: "close" | "quit" | null = null;
  // The decision the open dialog will carry out; also stops a repeated close from stacking dialogs.
  let asking: "close" | "quit" | null = null;
  let discarded = false;

  const onQuit = () => { quitting = true; };
  host.on("before-quit", onQuit);
  window.on("closed", () => host.removeListener("before-quit", onQuit));
  // Electron emits "close" before it runs the page's beforeunload.
  window.on("close", (event: Event) => {
    if (asking) {
      // Stop a repeated close here, before it reaches the page: a beforeunload still in flight
      // when the dialog is answered would otherwise open the dialog again.
      if (quitting) asking = "quit";
      event.preventDefault();
      return;
    }
    pending = quitting ? "quit" : "close";
  });
  window.webContents.on("will-prevent-unload", (event: Event) => {
    const action = pending;
    pending = null;
    if (discarded) {
      event.preventDefault();
      return;
    }
    if (!action || asking) return;
    asking = action;
    // Quit from the dock or taskbar can reach a minimized window, where a sheet would stay hidden.
    if (window.isMinimized()) window.restore();
    ask(window, discardPrompt).then(({ response }) => {
      const decided = asking;
      asking = null;
      if (window.isDestroyed()) return;
      if (response !== DISCARD) {
        // Electron has already cancelled the quit; a later window close on macOS must not finish it.
        quitting = false;
        return;
      }
      discarded = true;
      if (decided === "quit") host.quit();
      else window.close();
    }, (error: unknown) => {
      asking = null;
      quitting = false;
      console.error("Could not ask about unsaved changes.", error);
    });
  });
}
