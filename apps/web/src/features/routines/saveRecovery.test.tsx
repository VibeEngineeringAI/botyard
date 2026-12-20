import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicWebhookEndpoint, Routine } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { createQueryClient } from "../../lib/queryClient.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { fakeApi } from "../computers/testApi.ts";
import { WebhookDetailPage, WebhookEditor } from "../webhooks/WebhookEditor.tsx";
import { draftFrom, RoutineDetailPage, RoutineEditor } from "./RoutineEditor.tsx";
import { EnabledSwitch } from "./RoutinesPage.tsx";
import { keepNewerEdits } from "./saveGuard.ts";

/** What the new item's page waits on before it opens (its code and data loading, in the app). */
const newPage = { hold: Promise.resolve() };

afterEach(() => {
  newPage.hold = Promise.resolve();
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

const routine: Routine = {
  id: "r2", name: "RSS digest", botId: "b_atlas", prompt: "Summarize the feed.", enabled: true, createdAt: 0, updatedAt: 0, createdBy: testAdmin.id,
  trigger: { type: "manual" },
};
const endpoint: PublicWebhookEndpoint = {
  id: "rss-watch", name: "RSS watch", url: "http://localhost:8802/hooks/rss-watch", hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0,
  createdBy: testAdmin.id, signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 },
  target: { type: "routine", routineId: "r2" },
};

interface Write {
  call: string;
  name?: string;
}

/**
 * A fake server that keeps its own copy of each item (a PATCH changes what later GETs return), behind a
 * network that can be cut (fetch throws, as a browser's does offline). With `slow`, every write waits until
 * the test releases it with `answer()`, oldest first. `writes` lists each write that reached the server.
 */
function server() {
  const db = { routine: { ...routine }, endpoint: { ...endpoint } };
  const gates: (() => void)[] = [];
  const net = {
    offline: false,
    slow: false,
    writes: [] as Write[],
    db,
    /** Lets the oldest held write reach the server and answer. */
    answer: async () => {
      await waitFor(() => expect(gates.length).toBeGreaterThan(0));
      await act(async () => gates.shift()!());
    },
  };
  const api = fakeApi({
    "GET /api/bots": { items: [{ id: "b_atlas", name: "Atlas" }] },
    "GET /api/routines": () => ({ items: [db.routine] }),
    "GET /api/webhooks": () => ({ items: [db.endpoint] }),
    "GET /api/routines/r2": () => db.routine,
    "GET /api/webhooks/rss-watch": () => db.endpoint,
    "GET /api/routines/r2/runs": { items: [] },
    "GET /api/webhooks/rss-watch/deliveries": { items: [] },
    "POST /api/routines/describe-cron": { valid: true, description: "Every weekday at 09:00", next: [] },
    "PATCH /api/routines/r2": (r: { body: Partial<Routine> }) => (db.routine = { ...db.routine, ...r.body, updatedAt: db.routine.updatedAt + 1 }),
    "POST /api/routines": (r: { body: object }) => ({ ...routine, ...r.body, id: "r_new" }),
    "PATCH /api/webhooks/rss-watch": (r: { body: { name?: string; enabled?: boolean } }) =>
      (db.endpoint = { ...db.endpoint, name: r.body.name ?? db.endpoint.name, enabled: r.body.enabled ?? db.endpoint.enabled, updatedAt: db.endpoint.updatedAt + 1 }),
    "POST /api/webhooks": (r: { body: { name: string } }) => ({ ...endpoint, id: "hook_new", name: r.body.name, secret: "whsec_once" }),
  });
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (net.offline) throw new TypeError("Failed to fetch");
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method !== "GET" && !path.endsWith("/describe-cron")) {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { name?: string }) : {};
      net.writes.push({ call: `${method} ${path}`, name: body.name });
      // Held before the server applies it, like a request still on the wire.
      if (net.slow) await new Promise<void>((r) => gates.push(r));
    }
    return api.fetch(input, init);
  }) as typeof fetch);
  return net;
}

function goOffline(net: { offline: boolean }) {
  net.offline = true;
  onlineManager.setOnline(false);
}
async function reconnect(net: { offline: boolean }) {
  net.offline = false;
  act(() => {
    onlineManager.setOnline(true);
    window.dispatchEvent(new Event("online"));
  });
  await new Promise((r) => setTimeout(r, 30));
}

/**
 * The real detail pages (the editor reads the item from the query cache, as in the app) and the new-item
 * editors on their own routes beside /computers, with the app's own query client, so leaving unmounts them.
 */
function renderApp(path: string) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const route = (p: string, component: () => React.ReactNode) => createRoute({ getParentRoute: () => root, path: p, component });
  const slowRoute = (p: string, text: string) => createRoute({ getParentRoute: () => root, path: p, loader: () => newPage.hold, component: () => <p>{text}</p> });
  const router = createRouter({
    routeTree: root.addChildren([
      route("/routines/new", () => <RoutineEditor />),
      slowRoute("/routines/r_new", "New routine page"),
      route("/routines/$routineId", RoutineDetailPage),
      route("/webhooks/new", () => <WebhookEditor />),
      slowRoute("/webhooks/hook_new", "New endpoint page"),
      // The routine list's Enabled switch beside the open routine, as on a wide screen.
      route("/side/$routineId", () => (
        <>
          <EnabledSwitch r={routine} />
          <RoutineDetailPage />
        </>
      )),
      route("/webhooks/$endpointId", WebhookDetailPage),
      route("/computers", () => <p>Computers</p>),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return router;
}

async function rename(user: UserEvent, to: string) {
  const name = await screen.findByLabelText("Name");
  await user.clear(name);
  await user.type(name, to);
}
/**
 * Submits the form directly (synthetic), as Enter does in the routine form, so a save can be asked for while
 * the Save button is busy with the previous one.
 */
async function saveWithEnter(user: UserEvent, to: string) {
  await rename(user, to);
  fireEvent.submit(screen.getByLabelText("Name").closest("form")!);
}

interface Form {
  label: string;
  path: string;
  button: "Save" | "Create";
  call: string;
  toast: string;
  /** Create forms: the text of the page the new item opens on. */
  newPage?: string;
  fill: (user: UserEvent) => Promise<void>;
}
const forms: Form[] = [
  { label: "routine edit", path: "/routines/r2", button: "Save", call: "PATCH /api/routines/r2", toast: "Routine saved.", fill: (u) => rename(u, "Stale") },
  {
    label: "routine create", path: "/routines/new", button: "Create", call: "POST /api/routines", toast: "Routine created.", newPage: "New routine page",
    fill: async (u) => {
      await rename(u, "Stale");
      await u.type(screen.getByLabelText("What the bot should do"), "Do it.");
      await u.click(screen.getByRole("radio", { name: "Manual" }));
    },
  },
  { label: "webhook edit", path: "/webhooks/rss-watch", button: "Save", call: "PATCH /api/webhooks/rss-watch", toast: "Endpoint saved.", fill: (u) => rename(u, "Stale") },
  {
    label: "webhook create", path: "/webhooks/new", button: "Create", call: "POST /api/webhooks", toast: "Endpoint created.", newPage: "New endpoint page",
    fill: async (u) => {
      await rename(u, "Stale");
      await screen.findByRole("option", { name: "RSS digest" });
      await u.selectOptions(screen.getByLabelText("Routine"), "r2");
    },
  },
];

async function discardAndGoToComputers(router: ReturnType<typeof renderApp>, user: UserEvent) {
  void router.navigate({ to: "/computers" });
  await user.click(await screen.findByRole("button", { name: "Discard changes" }));
  await screen.findByText("Computers");
}

describe.each(forms)("$label: Discard", (form) => {
  it("offline save, Discard, Computers, reconnect: nothing is sent and the author stays on Computers", async () => {
    const net = server();
    const user = userEvent.setup();
    const router = renderApp(form.path);
    await form.fill(user);

    goOffline(net);
    await user.click(screen.getByRole("button", { name: form.button }));
    // It fails now, in the form, instead of waiting for the network.
    await screen.findByRole("alert");
    await discardAndGoToComputers(router, user);
    await reconnect(net);

    expect(net.writes).toEqual([]);
    expect(router.state.location.pathname).toBe("/computers");
  });

  it("a save already sent may finish after Discard, but does not move the author or toast", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    const router = renderApp(form.path);
    await form.fill(user);

    await user.click(screen.getByRole("button", { name: form.button }));
    await waitFor(() => expect(net.writes).toEqual([{ call: form.call, name: "Stale" }]));
    await discardAndGoToComputers(router, user);
    await net.answer();
    await reconnect(net);

    expect(net.writes).toEqual([{ call: form.call, name: "Stale" }]);
    expect(router.state.location.pathname).toBe("/computers");
    expect(screen.queryByText(form.toast)).toBeNull();
  });
});

describe.each(forms.filter((f) => f.button === "Create"))("$label: one at a time", (form) => {
  it("a second Create while the first is on its way makes nothing", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    renderApp(form.path);
    await form.fill(user);
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(net.writes).toHaveLength(1));
    fireEvent.submit(screen.getByLabelText("Name").closest("form")!);
    await net.answer();
    await new Promise((r) => setTimeout(r, 30));
    expect(net.writes.map((w) => w.call)).toEqual([form.call]);
  });

  it("a second Create after the first answered, while the new page is still opening, makes nothing", async () => {
    const net = server();
    let open!: () => void;
    newPage.hold = new Promise((r) => (open = r));
    const user = userEvent.setup();
    renderApp(form.path);
    await form.fill(user);
    await user.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByText(form.toast);
    // Answered, the form still showing: the button stays busy and another submit is ignored.
    expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(true);
    fireEvent.submit(screen.getByLabelText("Name").closest("form")!);
    await new Promise((r) => setTimeout(r, 30));
    act(() => open());
    await screen.findByText(form.newPage!);
    expect(net.writes.map((w) => w.call)).toEqual([form.call]);
  });
});

describe.each(forms.filter((f) => f.button === "Save"))("$label: newer edits and save order", (form) => {
  const item = (net: ReturnType<typeof server>) => (form.label.startsWith("routine") ? net.db.routine : net.db.endpoint);

  it("a save waiting behind one on the wire is not sent once the author discards and leaves", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    const router = renderApp(form.path);
    await screen.findByLabelText("Name");

    await saveWithEnter(user, "First");
    await waitFor(() => expect(net.writes).toHaveLength(1));
    await saveWithEnter(user, "Second");
    await discardAndGoToComputers(router, user);
    await net.answer();
    await reconnect(net);

    expect(net.writes).toEqual([{ call: form.call, name: "First" }]);
    expect(router.state.location.pathname).toBe("/computers");
    expect(screen.queryByText(form.toast)).toBeNull();
  });

  it("two offline saves, reconnect: nothing is sent and the latest draft stays", async () => {
    const net = server();
    const user = userEvent.setup();
    renderApp(form.path);
    await screen.findByLabelText("Name");

    goOffline(net);
    await saveWithEnter(user, "First");
    await screen.findByRole("alert");
    await saveWithEnter(user, "Second");
    await rename(user, "Latest");
    await reconnect(net);

    expect(net.writes).toEqual([]);
    expect(screen.getByDisplayValue("Latest")).toBeTruthy();
  });

  it("sends a second save only after the first has answered, so the server and the form end on the second", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    renderApp(form.path);
    await screen.findByLabelText("Name");

    await saveWithEnter(user, "First");
    await waitFor(() => expect(net.writes).toHaveLength(1));
    await saveWithEnter(user, "Second");
    await new Promise((r) => setTimeout(r, 30));
    // Not on the wire yet: it cannot overtake the first.
    expect(net.writes).toEqual([{ call: form.call, name: "First" }]);

    await net.answer();
    await waitFor(() => expect(net.writes).toHaveLength(2));
    expect(screen.getByDisplayValue("Second")).toBeTruthy();
    await net.answer();

    expect(net.writes).toEqual([{ call: form.call, name: "First" }, { call: form.call, name: "Second" }]);
    expect(item(net).name).toBe("Second");
    await screen.findByText(form.toast);
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true));
    expect(screen.getByDisplayValue("Second")).toBeTruthy();
  });

  it("drops a waiting save that a newer one replaced, and sends only the latest", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    renderApp(form.path);
    await screen.findByLabelText("Name");

    await saveWithEnter(user, "First");
    await waitFor(() => expect(net.writes).toHaveLength(1));
    await saveWithEnter(user, "Second");
    await saveWithEnter(user, "Third");
    await net.answer();
    await net.answer();

    expect(net.writes).toEqual([{ call: form.call, name: "First" }, { call: form.call, name: "Third" }]);
    expect(item(net).name).toBe("Third");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true));
    expect(screen.getByDisplayValue("Third")).toBeTruthy();
  });

  it("keeps a name edit and an Enabled toggle made while a slow save was in flight", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    renderApp(form.path);
    await screen.findByLabelText("Name");

    await rename(user, "Sent");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(net.writes).toHaveLength(1));
    await user.type(screen.getByLabelText("Name"), " then more");
    await user.click(screen.getByRole("switch", { name: "Enabled" }));
    await net.answer();
    await screen.findByText(form.toast);
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByDisplayValue("Sent then more")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Enabled" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
  });
});

it("keepNewerEdits takes the saved values except fields changed since sending", () => {
  const sent = { ...draftFrom(routine), name: "Sent" };
  const saved = { ...sent, name: "Sent (trimmed by server)" };
  expect(keepNewerEdits(sent, sent, saved)).toEqual(saved);
  expect(keepNewerEdits({ ...sent, prompt: "Newer" }, sent, saved)).toEqual({ ...saved, prompt: "Newer" });
});

describe("settings of a trigger or target the saved item doesn't use", () => {
  it("routine: a schedule set aside for Manual survives a save, and is not an unsaved change", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    renderApp("/routines/r2");
    await user.click(await screen.findByRole("radio", { name: "Schedule" }));
    await user.clear(screen.getByLabelText("Cron"));
    await user.type(screen.getByLabelText("Cron"), "0 12 * * *");
    await user.click(screen.getByRole("radio", { name: "Manual" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(net.writes).toHaveLength(1));
    // Back to Schedule while the Manual save is on the wire.
    await user.click(screen.getByRole("radio", { name: "Schedule" }));
    await net.answer();
    await screen.findByText("Routine saved.");

    expect(screen.getByLabelText<HTMLInputElement>("Cron").value).toBe("0 12 * * *");
    await user.click(screen.getByRole("radio", { name: "Manual" }));
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
  });

  it("webhook: a bot target set aside for a routine survives a save, and is not an unsaved change", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    renderApp("/webhooks/rss-watch");
    await user.click(await screen.findByRole("radio", { name: "A bot with a prompt" }));
    await screen.findByRole("option", { name: "Atlas" });
    await user.selectOptions(screen.getByLabelText("Bot"), "b_atlas");
    await user.clear(screen.getByLabelText("Prompt template"));
    await user.type(screen.getByLabelText("Prompt template"), "Custom prompt");
    await user.click(screen.getByRole("radio", { name: "A routine" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(net.writes).toHaveLength(1));
    await user.click(screen.getByRole("radio", { name: "A bot with a prompt" }));
    await net.answer();
    await screen.findByText("Endpoint saved.");

    expect(screen.getByLabelText<HTMLSelectElement>("Bot").value).toBe("b_atlas");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Prompt template").value).toBe("Custom prompt");
    await user.click(screen.getByRole("radio", { name: "A routine" }));
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
  });
});

it("the routine list's Enabled switch waits for the editor's save of the same routine", async () => {
  const net = server();
  net.slow = true;
  const user = userEvent.setup();
  renderApp("/side/r2");
  await rename(user, "Sent");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(net.writes).toHaveLength(1));
  await user.click(screen.getByRole("switch", { name: "RSS digest enabled" }));
  await new Promise((r) => setTimeout(r, 30));
  expect(net.writes).toHaveLength(1);

  await net.answer();
  await waitFor(() => expect(net.writes).toHaveLength(2));
  await net.answer();
  expect(net.writes).toEqual([{ call: "PATCH /api/routines/r2", name: "Sent" }, { call: "PATCH /api/routines/r2", name: undefined }]);
  await waitFor(() => expect(net.db.routine).toMatchObject({ name: "Sent", enabled: false }));
});
