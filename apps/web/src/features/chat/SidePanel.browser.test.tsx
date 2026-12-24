/** The side panel's Browser tab: its live screen is code loaded when the tab is wanted, not with the chat. */
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot } from "@botyard/core";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { DirectPanel } from "./SidePanel.tsx";

const juno = {
  id: "b_juno", name: "Juno", role: "", instructions: "", color: "#3867C8", glyph: "circle",
  routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
  computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all", requireApprovalFor: [], createdAt: 0, updatedAt: 0,
} as Bot;

afterEach(resetFetch);

describe("DirectPanel Browser tab", () => {
  it("shows the screen view once its code arrives, keeping the tabs usable meanwhile", async () => {
    mockApi({});
    renderWithProviders(<DirectPanel bot={juno} computerLoading={false} conversationId="conv_juno" activeTab="browser" />);
    const tabs = await screen.findByRole("tablist", { name: "Bot panel views" });
    // Pointing at the tab strip asks for the code early; a no-op once it is here.
    fireEvent.pointerOver(within(tabs).getByRole("tab", { name: "Details" }));
    const panel = screen.getByRole("tabpanel");
    expect(await within(panel).findByText("The computer is off.", undefined, { timeout: 5000 })).toBeTruthy();
    expect(within(tabs).getByRole("tab", { name: "Browser" }).getAttribute("aria-selected")).toBe("true");
  });
});
