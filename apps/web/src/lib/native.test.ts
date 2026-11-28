import { afterEach, describe, expect, it, vi } from "vitest";
import { capacitorApp, handleBack, onAppWake, trackVisualViewport } from "./native.ts";

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("handleBack", () => {
  it("closes the topmost open dialog through its cancel handler first", () => {
    document.body.innerHTML = `<dialog open id="a"></dialog><dialog open id="b"></dialog>`;
    const cancelled: string[] = [];
    for (const d of document.querySelectorAll("dialog")) d.addEventListener("cancel", () => cancelled.push(d.id));
    const history = { canGoBack: () => true, back: vi.fn() };
    const exit = vi.fn();
    handleBack(history, exit);
    expect(cancelled).toEqual(["b"]);
    expect(history.back).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("goes back in history, and leaves the app only at the root", () => {
    const exit = vi.fn();
    const back = vi.fn();
    handleBack({ canGoBack: () => true, back }, exit);
    expect(back).toHaveBeenCalledOnce();
    handleBack({ canGoBack: () => false, back }, exit);
    expect(exit).toHaveBeenCalledOnce();
    expect(back).toHaveBeenCalledOnce();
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
