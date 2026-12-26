import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@botyard/core";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { newDraft } from "./botForm.ts";
import { NewBotDialog } from "./NewBotDialog.tsx";
import { newBotState, readNewBotState, STARTERS, suggestName, toggleStarter } from "./quickStart.ts";

afterEach(resetFetch);

const [research, writing] = STARTERS as [(typeof STARTERS)[number], (typeof STARTERS)[number]];
const named = (...names: string[]) => names.map((name) => ({ name }) as Bot);

describe("starting points", () => {
  it("suggests a name no bot has yet, whatever its case", () => {
    expect(suggestName(research, [])).toBe("Scout");
    expect(suggestName(research, named("scout", "Scout 2"))).toBe("Scout 3");
  });

  it("swaps and clears its own suggestion, but keeps a typed name", () => {
    const first = toggleStarter(newDraft([], []), research, [], false);
    expect(first).toMatchObject({ name: "Scout", role: "Research" });
    const second = toggleStarter(first, writing, [], false);
    expect(second).toMatchObject({ name: "Quill", role: "Writing" });
    expect(toggleStarter(second, writing, [], false)).toMatchObject({ name: "", role: "" });
    expect(toggleStarter({ ...first, name: "Marlow" }, writing, [], true)).toMatchObject({ name: "Marlow", role: "Writing" });
  });

  it("carries the role to the full form and drops one it does not know", () => {
    const state = newBotState(toggleStarter(newDraft([], []), research, [], false));
    expect(readNewBotState(state)).toMatchObject({ name: "Scout", role: "Research" });
    expect(readNewBotState({ ...state, newBotRole: { odd: true } })).not.toHaveProperty("role");
    expect(readNewBotState({})).toBeUndefined();
  });
});

function open() {
  const server = mockApi({
    "GET /api/providers": () => ({ items: [] }),
    "POST /api/bots": (body) => ({ ...(body as object), id: "bot_new", createdAt: 1, updatedAt: 1 }),
    "POST /api/conversations": () => ({ id: "c_new", kind: "direct", botIds: ["bot_new"], createdAt: 1, updatedAt: 1 }),
  });
  renderWithProviders(<NewBotDialog open onClose={() => {}} bots={[]} />);
  return server;
}

it("creates a bot from a starting point without typing", async () => {
  const server = open();
  const dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
  await userEvent.click(dialog.getByRole("button", { name: "Research" }));
  expect(dialog.getByRole("button", { name: "Research" }).getAttribute("aria-pressed")).toBe("true");
  await userEvent.click(dialog.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots", "/api/conversations"]));
  expect(server.writes()[0]!.body).toMatchObject({ name: "Scout", role: "Research" });
});

it("leaves room for phone users to pick a role before opening the keyboard", async () => {
  vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} }));
  try {
    open();
    const dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
    const name = dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" });
    expect(document.activeElement).not.toBe(name);
    await userEvent.click(dialog.getByRole("button", { name: "Research" }));
    expect(name.value).toBe("Scout");
    expect(document.activeElement).not.toBe(name);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps colour and shape folded, and puts focus on a missing name", async () => {
  const server = open();
  const dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
  expect(dialog.getByText("Change colour and shape").closest("details")!.open).toBe(false);
  await userEvent.click(dialog.getByRole("button", { name: "Create" }));
  expect(await dialog.findByText("Give the bot a name.")).toBeTruthy();
  expect(document.activeElement).toBe(dialog.getByRole("textbox", { name: "Name" }));
  expect(server.writes()).toEqual([]);
});

it("keeps a typed name even when it matches a starter suggestion", async () => {
  open();
  const dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
  const name = dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" });
  await userEvent.type(name, "Scout");
  await userEvent.click(dialog.getByRole("button", { name: "Research" }));
  await userEvent.click(dialog.getByRole("button", { name: "Writing" }));
  expect(name.value).toBe("Scout");
});
