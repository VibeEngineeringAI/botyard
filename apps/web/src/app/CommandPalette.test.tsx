import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, ConversationListItem, Routine } from "@botyard/core";
import { getThemePreference, setThemePreference } from "../lib/theme.ts";
import { renderApp } from "../test/app.tsx";
import { mockApi, resetFetch } from "../test/mockApi.ts";
import { testAdmin, testMember } from "../test/viewers.ts";
import { Shell } from "./Shell.tsx";

afterEach(() => {
  resetFetch();
  setThemePreference("light");
});

const atlas: Bot = {
  id: "bot_atlas",
  name: "Atlas",
  role: "Research lead",
  instructions: "",
  color: "#6D4AD9",
  glyph: "circle",
  routing: { primary: { provider: "prv_or", model: "anthropic/claude-sonnet-5.5" }, fallbacks: [] },
  computer: { enabled: false, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all",
  requireApprovalFor: [],
  createdBy: testAdmin.id,
  createdAt: 1,
  updatedAt: 2,
};

const juno: Bot = {
  ...atlas,
  id: "bot_juno",
  name: "Juno",
  role: "Ops engineer",
  createdBy: testAdmin.id,
};

const atlasChat: ConversationListItem = {
  id: "c_atlas",
  kind: "direct",
  title: "Atlas",
  botIds: ["bot_atlas"],
  maxBotTurns: 3,
  ownerId: testAdmin.id,
  memberIds: [],
  unread: 0,
  createdAt: 1,
  updatedAt: 2,
};

const launchGroup: ConversationListItem = {
  id: "g_launch",
  kind: "group",
  title: "Launch room",
  botIds: ["bot_atlas", "bot_juno"],
  maxBotTurns: 3,
  ownerId: testAdmin.id,
  memberIds: [testAdmin.id],
  unread: 0,
  createdAt: 1,
  updatedAt: 2,
};

const morningRoutine: Routine = {
  id: "r_morning",
  name: "Morning brief",
  botId: "bot_atlas",
  prompt: "Summarize news.",
  trigger: { type: "manual" },
  enabled: true,
  createdAt: 1,
  updatedAt: 2,
};

function setupShell(viewer = testAdmin, extraRoutes: Record<string, (body: unknown) => unknown> = {}) {
  const api = mockApi({
    "GET /api/auth/me": () => viewer,
    "GET /api/bots": () => ({ items: [atlas, juno] }),
    "GET /api/conversations": () => ({ items: [atlasChat, launchGroup] }),
    "GET /api/routines": () => ({ items: [morningRoutine] }),
    "GET /api/approvals": () => ({
      items: [
        {
          conversationId: "conv_bg",
          conversationKind: "run",
          conversationTitle: "Nightly",
          messageId: "m1",
          botId: "bot_atlas",
          botName: "Atlas",
          kind: "tool_approval",
          generation: 1,
          requestedAt: 1000,
          calls: [],
        },
      ],
    }),
    "POST /api/conversations": () => ({
      ...atlasChat,
      id: "c_juno",
      title: "Juno",
      botIds: ["bot_juno"],
    }),
    ...extraRoutes,
  });

  const rendered = renderApp(
    "/chats",
    {
      "/chats/$conversationId": () => <p>Thread view</p>,
      "/chats/new": () => <p>New chat page</p>,
      "/approvals": () => <p>Approvals page</p>,
      "/routines": () => <p>Routines page</p>,
      "/routines/new": () => <p>New routine page</p>,
      "/routines/$routineId": () => <p>Routine detail page</p>,
      "/webhooks": () => <p>Webhooks page</p>,
      "/library": () => <p>Library page</p>,
      "/memory": () => <p>Memory page</p>,
      "/marketplace": () => <p>Marketplace page</p>,
      "/computers": () => <p>Computers page</p>,
      "/account": () => <p>Account page</p>,
      "/models": () => <p>Models page</p>,
      "/usage": () => <p>Usage page</p>,
      "/settings": () => <p>Settings page</p>,
    },
    Shell,
  );
  return { ...rendered, api };
}

describe("CommandPalette", () => {
  it("opens via Ctrl+K, lazily fetches bots and routines, and closes on Escape", async () => {
    const { api } = setupShell();
    await screen.findByText("Chats page");

    // Bots and routines are not fetched before the palette opens.
    expect(api.calls.some((c) => c.path === "/api/bots")).toBe(false);
    expect(api.calls.some((c) => c.path === "/api/routines")).toBe(false);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const listbox = within(dialog).getByRole("listbox", { name: "Command results" });

    // Bots, group chats, routines, and pending approvals count appear once loaded.
    expect(await within(listbox).findByRole("option", { name: /^Atlas/ })).toBeTruthy();
    expect(within(listbox).getByRole("option", { name: /Launch room/ })).toBeTruthy();
    expect(within(listbox).getByRole("option", { name: /Morning brief/ })).toBeTruthy();
    const approvalsOpt = within(listbox).getByRole("option", { name: /Pending approvals/ });
    expect(approvalsOpt.textContent).toContain("1");

    const input = within(dialog).getByRole("combobox");
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });

  it("opens from the rail search button and toggles closed with Cmd+K", async () => {
    setupShell();
    await screen.findByText("Chats page");

    const searchBtn = screen.getByRole("button", { name: /^Search \(/ });
    await userEvent.click(searchBtn);
    expect(await screen.findByRole("combobox")).toBeTruthy();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });

  it("supports keyboard navigation (ArrowDown/ArrowUp/Enter) to jump to a routine", async () => {
    const { router } = setupShell();
    await screen.findByText("Chats page");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");
    await within(dialog).findByRole("option", { name: /Morning brief/ });

    await userEvent.type(input, "brief");
    const options = within(dialog).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/routines/r_morning"));
  });

  it("navigates across results with ArrowDown and ArrowUp", async () => {
    setupShell();
    await screen.findByText("Chats page");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");
    const options = within(dialog).getAllByRole("option");
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(within(dialog).getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(within(dialog).getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("jumps straight to a bot's existing direct chat or starts one when absent", async () => {
    const { router, api } = setupShell();
    await screen.findByText("Chats page");

    // Existing direct chat for Atlas.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const atlasOption = await within(dialog).findByRole("option", { name: /^Atlas/ });
    await userEvent.click(atlasOption);
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/c_atlas"));

    // No existing direct chat for Juno -> creates one and navigates.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog2 = await screen.findByRole("dialog", { name: "Command palette" });
    const junoOption = await within(dialog2).findByRole("option", { name: /^Juno/ });
    await userEvent.click(junoOption);
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/c_juno"));
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["bot_juno"] } }]);
  });

  it("toggles the theme from Quick actions", async () => {
    setThemePreference("light");
    setupShell();
    await screen.findByText("Chats page");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    await userEvent.click(within(dialog).getByRole("option", { name: /Toggle theme/ }));
    expect(getThemePreference()).toBe("dark");
  });

  it("hides admin navigation entries from members and shows empty state on unmatched query", async () => {
    setupShell(testMember);
    await screen.findByText("Chats page");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(within(dialog).queryByRole("option", { name: /^Models/ })).toBeNull();
    expect(within(dialog).queryByRole("option", { name: /^Usage/ })).toBeNull();
    expect(within(dialog).queryByRole("option", { name: /^Workspace Settings/ })).toBeNull();
    expect(within(dialog).getByRole("option", { name: /^Account/ })).toBeTruthy();

    const input = within(dialog).getByRole("combobox");
    await userEvent.type(input, "zzzz-no-match");
    expect(within(dialog).getByText("No matching commands, chats or routines.")).toBeTruthy();
  });
});
