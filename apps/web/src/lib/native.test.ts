import { afterEach, describe, expect, it, vi } from "vitest";
import { showModalDialog } from "./modals.ts";
import { capacitorApp, handleBack, onAppWake, trackVisualViewport } from "./native.ts";

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("handleBack", () => {
  const dialog = (id: string) => {
    const d = document.createElement("dialog");
    d.id = id;
    document.body.append(d);
    return d;
  };

  it("cancels the most recently opened modal, not the last one in the document", () => {
    const [a, b] = [dialog("a"), dialog("b")];
    const cancelled: string[] = [];
    for (const d of [a, b]) d.addEventListener("cancel", () => cancelled.push(d.id));
    showModalDialog(b);
    showModalDialog(a);
    const history = { canGoBack: () => true, back: vi.fn() };
    const exit = vi.fn();
    handleBack(history, exit);
    expect(cancelled).toEqual(["a"]);
    a.close();
    handleBack(history, exit);
    expect(cancelled).toEqual(["a", "b"]);
    expect(history.back).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("navigates past an inline (non-modal) open dialog", () => {
    const inline = dialog("inline");
    inline.setAttribute("open", "");
    const cancel = vi.fn();
    inline.addEventListener("cancel", cancel);
    const back = vi.fn();
    handleBack({ canGoBack: () => true, back }, vi.fn());
    expect(back).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("forgets a modal that was closed, demoted to inline, or removed from the page", () => {
    const [closed, demoted, removed] = [dialog("closed"), dialog("demoted"), dialog("removed")];
    for (const d of [closed, demoted, removed]) showModalDialog(d);
    closed.close();
    demoted.close();
    demoted.setAttribute("open", "");
    removed.remove();
    const back = vi.fn();
    handleBack({ canGoBack: () => true, back }, vi.fn());
    expect(back).toHaveBeenCalledOnce();
  });

  it("keeps a modal that was re-shown before its close event arrived", () => {
    const d = dialog("d");
    d.setAttribute("open", "");
    showModalDialog(d);
    // Browsers queue `close`; it can land after the dialog is open again.
    d.dispatchEvent(new Event("close"));
    const cancel = vi.fn();
    d.addEventListener("cancel", cancel);
    handleBack({ canGoBack: () => true, back: vi.fn() }, vi.fn());
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("goes back in history, and leaves the app only at the root", async () => {
    const exit = vi.fn();
    const back = vi.fn();
    await handleBack({ canGoBack: () => true, back }, exit);
    expect(back).toHaveBeenCalledOnce();
    await handleBack({ canGoBack: () => false, back }, exit);
    expect(exit).toHaveBeenCalledOnce();
    expect(back).toHaveBeenCalledOnce();
  });

  it("leaves the app from the root only when every blocker allows it", async () => {
    const location = { href: "/routines/r2", pathname: "/routines/r2", search: "", hash: "", state: { __TSR_index: 0 } };
    const seen: unknown[] = [];
    let answer = true;
    const history = {
      canGoBack: () => false,
      back: vi.fn(),
      location,
      _getBlockers: () => [{ blockerFn: (args: unknown) => (seen.push(args), answer) }],
    };
    const exit = vi.fn();
    await handleBack(history, exit);
    expect(exit).not.toHaveBeenCalled();
    expect(seen[0]).toMatchObject({ currentLocation: location, action: "BACK" });
    answer = false;
    await handleBack(history, exit);
    expect(exit).toHaveBeenCalledOnce();
    expect(history.back).not.toHaveBeenCalled();
  });
});

describe("capacitorApp", () => {
  it("is undefined in a plain browser and on Capacitor's web platform", () => {
    expect(capacitorApp()).toBeUndefined();
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => false, Plugins: { App: {} } };
    expect(capacitorApp()).toBeUndefined();
  });

  it("returns the native App plugin when the shell provides it", () => {
    const App = { addListener: vi.fn(), exitApp: vi.fn() };
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, Plugins: { App } };
    expect(capacitorApp()).toBe(App);
  });
});

describe("onAppWake", () => {
  function setVisibility(v: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("wakes after a long enough hidden spell, on online, and on Capacitor resume", async () => {
    vi.useFakeTimers();
    let resume: (() => void) | undefined;
    const remove = vi.fn();
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        App: {
          addListener: (event: string, cb: () => void) => {
            if (event === "resume") resume = cb;
            return Promise.resolve({ remove });
          },
          exitApp: vi.fn(),
        },
      },
    };
    const wake = vi.fn();
    const off = onAppWake(wake, { minHiddenMs: 1000 });

    setVisibility("hidden");
    vi.advanceTimersByTime(200);
    setVisibility("visible");
    expect(wake).not.toHaveBeenCalled();

    setVisibility("hidden");
    vi.advanceTimersByTime(1500);
    setVisibility("visible");
    expect(wake).toHaveBeenLastCalledWith("visible");

    resume?.();
    expect(wake).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    window.dispatchEvent(new Event("online"));
    expect(wake).toHaveBeenLastCalledWith("online");
    vi.advanceTimersByTime(2000);

    resume?.();
    expect(wake).toHaveBeenLastCalledWith("resume");
    expect(wake).toHaveBeenCalledTimes(3);

    off();
    await Promise.resolve();
    expect(remove).toHaveBeenCalled();
    window.dispatchEvent(new Event("online"));
    expect(wake).toHaveBeenCalledTimes(3);
  });
});

describe("trackVisualViewport", () => {
  it("mirrors the visual viewport height into --app-height", () => {
    const listeners = new Map<string, () => void>();
    const vv = { height: 500, offsetTop: 0, addEventListener: (t: string, f: () => void) => listeners.set(t, f), removeEventListener: vi.fn() };
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (cb(0), 1));
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    const off = trackVisualViewport(window);
    expect(document.documentElement.style.getPropertyValue("--app-height")).toBe("500px");
    vv.height = 320; // keyboard opened
    listeners.get("resize")?.();
    expect(document.documentElement.style.getPropertyValue("--app-height")).toBe("320px");
    off();
    expect(document.documentElement.style.getPropertyValue("--app-height")).toBe("");
    raf.mockRestore();
  });
});
