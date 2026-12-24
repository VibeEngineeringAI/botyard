import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp } from "../test/app.tsx";
import { mockApi, resetFetch } from "../test/mockApi.ts";
import { testAdmin } from "../test/viewers.ts";

// The palette's code cannot be fetched (offline, or a deploy removed the old chunk).
vi.mock("./CommandPalette.tsx", () => {
  throw new Error("Failed to fetch dynamically imported module: /assets/CommandPalette-old.js");
});

afterEach(resetFetch);

describe("Shell command palette loading", () => {
  it("says search could not be loaded and stays usable when the palette's code fails to load", async () => {
    mockApi({
      "GET /api/auth/me": () => testAdmin,
      "GET /api/conversations": () => ({ items: [] }),
      "GET /api/approvals": () => ({ items: [] }),
    });
    const { Shell } = await import("./Shell.tsx");
    renderApp("/chats", {}, Shell);
    await screen.findByText("Chats page");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(await screen.findByText("Search couldn't be loaded. Check your connection and try again.")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    // Asking again tries again rather than reusing the failure.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.getAllByText("Search couldn't be loaded. Check your connection and try again.").length).toBeGreaterThanOrEqual(1));
    expect(screen.getByText("Chats page")).toBeTruthy();
  });
});
