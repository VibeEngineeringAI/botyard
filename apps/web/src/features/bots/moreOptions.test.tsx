/**
 * "More options" in the New bot dialog opens the full new-bot form with what was
 * already chosen there, through the real app router and its history.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createBrowserHistory, createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { Bot } from "@botyard/core";
import { router as appRouter } from "../../app/router.tsx";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";

afterEach(resetFetch);

// One existing bot, so a new one is offered the next unused colour and shape: green triangle.
const atlas: Bot = {
  id: "bot_atlas",
  name: "Atlas",
  role: "",
  instructions: "",
  color: "#3867C8",
  glyph: "circle",
  computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all",
  requireApprovalFor: [],
  createdAt: 1,
  updatedAt: 2,
};
const PURPLE = "#854FB2";

function serve() {
  return mockApi({
    "GET /api/auth/me": () => testAdmin,
    "GET /api/bots": () => ({ items: [atlas] }),
    "GET /api/computers": () => ({ items: [] }),
    "GET /api/providers": () => ({ items: [] }),
    "GET /api/models/policies": () => ({ items: [] }),
    "GET /api/users": () => ({ items: [testAdmin] }),
    "GET /api/conversations": () => ({ items: [] }),
    "GET /api/inbox": () => ({ items: [] }),
    "POST /api/bots": (body) => ({ ...atlas, ...(body as object), id: "bot_new", createdAt: 3, updatedAt: 3 }),
    "POST /api/conversations": () => ({ id: "c_new", kind: "direct", botIds: ["bot_new"], createdAt: 3, updatedAt: 3 }),
  });
}

/** `browser` uses jsdom's real history, where Back is a popstate that unsaved-changes guards can block. */
function open(path: string, { browser = false } = {}) {
  if (browser) window.history.replaceState(null, "", path);
  const history = browser ? createBrowserHistory() : createMemoryHistory({ initialEntries: [path] });
  const router = createRouter({ routeTree: appRouter.routeTree, history });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider><RouterProvider router={router} /></ToastProvider>
    </QueryClientProvider>,
  );
  return router;
}

const form = () => screen.findByRole("heading", { level: 1, name: "New bot" }).then(() => screen.findByRole("textbox", { name: /^Name/ }));
const checked = (group: string) => screen.getByRole("radiogroup", { name: group }).querySelector("input:checked")?.getAttribute("aria-label");

async function chooseInDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "New bot" }));
  const dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
  await user.type(dialog.getByRole("textbox", { name: "Name" }), "Invoice checker");
  await user.click(dialog.getByText("Change colour and shape"));
  await user.click(dialog.getByRole("radio", { name: "Purple" }));
  await user.click(dialog.getByRole("radio", { name: "Twin antennae, hexagon badge" }));
  expect(dialog.getByRole("img", { name: "Purple bot, twin antennae, hexagon badge" })).toBeTruthy();
  await user.click(dialog.getByRole("link", { name: "More options" }));
}

it("opens the full form with the name, colour and shape chosen in New bot, then creates that bot", async () => {
  const server = serve();
  const user = userEvent.setup();
  const router = open("/chats");
  await chooseInDialog(user);

  const name = (await form()) as HTMLInputElement;
  expect(screen.queryByRole("dialog", { name: "New bot" })).toBeNull();
  expect(name.value).toBe("Invoice checker");
  expect(screen.getByRole("img", { name: "Purple bot, twin antennae, hexagon badge" })).toBeTruthy();
  expect(checked("Colour")).toBe("Purple");
  expect(checked("Shape")).toBe("Twin antennae, hexagon badge");
  expect(screen.getByText("Unsaved changes")).toBeTruthy();
  // Nothing in the address, and the history entry no longer holds the draft once read.
  expect(router.state.location.href).toBe("/chats/new");
  await waitFor(() => expect(router.state.location.state).not.toHaveProperty("newBotDraft"));
  expect(name.value).toBe("Invoice checker");

  await user.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats/c_new"));
  const created = server.writes().find((c) => c.path === "/api/bots");
  expect(created?.body).toMatchObject({ name: "Invoice checker", color: PURPLE, glyph: "hex" });
});

it("asks before browser Back discards the carried draft, and Forward doesn't bring it back", async () => {
  serve();
  const user = userEvent.setup();
  const router = open("/chats", { browser: true });
  await chooseInDialog(user);
  await form();
  await waitFor(() => expect(router.state.location.state).not.toHaveProperty("newBotDraft"));

  router.history.back();
  const leave = within(await screen.findByRole("dialog", { name: "Leave without saving?" }));
  await user.click(leave.getByRole("button", { name: "Keep editing" }));
  expect(router.state.location.pathname).toBe("/chats/new");
  expect(((await form()) as HTMLInputElement).value).toBe("Invoice checker");

  router.history.back();
  await user.click(within(await screen.findByRole("dialog", { name: "Leave without saving?" })).getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
  expect(screen.queryByRole("dialog", { name: "New bot" })).toBeNull();

  router.history.forward();
  const name = (await form()) as HTMLInputElement;
  expect(name.value).toBe("");
  expect(checked("Colour")).toBe("Green");
  expect(checked("Shape")).toBe("Pointed ears, triangle badge");
  expect(screen.queryByText("Unsaved changes")).toBeNull();
});

it("opens a blank form on direct entry and from an untouched dialog, and a cancelled dialog carries nothing", async () => {
  serve();
  const user = userEvent.setup();
  const router = open("/chats/new");
  let name = (await form()) as HTMLInputElement;
  expect(name.value).toBe("");
  expect(checked("Colour")).toBe("Green");
  expect(checked("Shape")).toBe("Pointed ears, triangle badge");
  expect(screen.queryByText("Unsaved changes")).toBeNull();

  await router.navigate({ to: "/chats" });
  await user.click(await screen.findByRole("button", { name: "New bot" }));
  let dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
  await user.type(dialog.getByRole("textbox", { name: "Name" }), "Throwaway");
  await user.click(dialog.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New bot" })).toBeNull());

  await user.click(screen.getByRole("button", { name: "New bot" }));
  dialog = within(await screen.findByRole("dialog", { name: "New bot" }));
  expect((dialog.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("");
  await user.click(dialog.getByRole("link", { name: "More options" }));
  name = (await form()) as HTMLInputElement;
  expect(name.value).toBe("");
  expect(screen.queryByText("Unsaved changes")).toBeNull();
  // Not dirty, so Back leaves without asking.
  router.history.back();
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
});

it("starts the form over when More options is used again from the new-bot page", async () => {
  serve();
  const user = userEvent.setup();
  const router = open("/chats/new");
  const first = (await form()) as HTMLInputElement;
  await user.type(first, "Draft one");
  const entries = router.history.length;

  await chooseInDialog(user);
  await waitFor(() => expect(((screen.getByRole("textbox", { name: /^Name/ })) as HTMLInputElement).value).toBe("Invoice checker"));
  expect(checked("Colour")).toBe("Purple");
  expect(checked("Shape")).toBe("Twin antennae, hexagon badge");
  await waitFor(() => expect(router.state.location.state).not.toHaveProperty("newBotDraft"));
  expect(router.state.location.pathname).toBe("/chats/new");
  expect(router.history.length).toBe(entries);
});
