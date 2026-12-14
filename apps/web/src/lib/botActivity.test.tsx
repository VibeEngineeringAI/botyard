import { act, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { getHideBotActivity, setHideBotActivity, useHideBotActivity } from "./botActivity.ts";

afterEach(() => setHideBotActivity(true));

it("reads storage once, not on every render of every message", () => {
  setHideBotActivity(false);
  const getItem = vi.spyOn(Storage.prototype, "getItem");
  for (let i = 0; i < 100; i++) expect(getHideBotActivity()).toBe(false);
  expect(getItem).not.toHaveBeenCalled();
});

it("follows the setter and another tab's change", () => {
  function Probe() {
    return <span>{useHideBotActivity() ? "hidden" : "shown"}</span>;
  }
  const view = render(<Probe />);
  expect(view.container.textContent).toBe("hidden");
  act(() => setHideBotActivity(false));
  expect(view.container.textContent).toBe("shown");
  // Another tab turns it back off: its write arrives as a storage event.
  localStorage.removeItem("botyard.botActivity");
  act(() => void window.dispatchEvent(new StorageEvent("storage", { key: "botyard.botActivity", newValue: null })));
  expect(view.container.textContent).toBe("hidden");
  localStorage.setItem("botyard.botActivity", "show");
  act(() => void window.dispatchEvent(new StorageEvent("storage", { key: null })));
  expect(view.container.textContent).toBe("shown");
});
