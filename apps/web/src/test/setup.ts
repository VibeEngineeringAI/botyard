import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
import { setTimeFormat } from "../lib/time.ts";

afterEach(() => {
  // Tests that opt into the node environment (the browser-driven ones) have no DOM to clean.
  if (typeof document !== "undefined") {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
  }
  // The time-format preference is app-wide state; every test starts from the default (12-hour).
  setTimeFormat(undefined);
});
