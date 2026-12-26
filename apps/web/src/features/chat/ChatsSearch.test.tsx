import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { fixtureBots } from "../../dev/fixtures.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { ChatsLayout } from "./ChatsLayout.tsx";

afterEach(resetFetch);

async function openSearch() {
  const empty = () => ({ items: [] });
  mockApi({
    "GET /api/bots": () => ({ items: [{ ...fixtureBots[0]!, name: "Scout", createdBy: testAdmin.id, role: "Find recipes" }] }),
    "GET /api/conversations": empty,
    "GET /api/computers": empty,
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  await screen.findByRole("button", { name: /^Scout/ });
  return screen.getByRole<HTMLInputElement>("searchbox", { name: "Search chats" });
}

it("announces empty results and restores the chat list and input focus on clear", async () => {
  const box = await openSearch();
  await userEvent.type(box, "missing");
  expect((await screen.findByText(/No chats match/)).closest('[role="status"]')).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Scout/ })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(document.activeElement).toBe(box);
  expect(box.value).toBe("");
  expect(screen.getByRole("button", { name: /^Scout/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
});

it("clears a role search with Escape except during text composition", async () => {
  const box = await openSearch();
  await userEvent.type(box, "recipes");
  expect(await screen.findByText("1 matching chat")).toBeTruthy();
  fireEvent.keyDown(box, { key: "Escape", isComposing: true });
  expect(box.value).toBe("recipes");
  await userEvent.keyboard("{Escape}");
  expect(box.value).toBe("");
  expect(document.activeElement).toBe(box);
});
