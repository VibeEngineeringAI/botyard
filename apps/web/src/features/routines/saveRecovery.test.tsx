import { notifyManager, onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicWebhookEndpoint, Routine } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { createQueryClient } from "../../lib/queryClient.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { fakeApi } from "../computers/testApi.ts";
import { forgetSecret, peekSecret } from "../webhooks/model.ts";
import { NewWebhookPage, WebhookDetailPage } from "../webhooks/WebhookEditor.tsx";
import { draftFrom, NewRoutinePage, RoutineDetailPage } from "./RoutineEditor.tsx";
import { keepNewerEdits } from "./saveGuard.ts";

const tanstackScheduler = (cb: () => void) => void setTimeout(cb, 0);

afterEach(() => {
  notifyManager.setScheduler(tanstackScheduler);
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
  for (const n of [1, 2, 3]) forgetSecret(`hook_new${n}`);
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
 * A fake server that keeps its own copy of each item (a PATCH changes what later GETs return, a POST adds an
 * item with the next id), behind a network that can be cut (fetch throws, as a browser's does offline).
 * Like the real server, a routine create with an idempotency key it has seen answers with the routine that
 * key made. Webhook creates have no key, so each one makes an endpoint.
 * With `slow`, every write waits until the test releases it with `answer()`, oldest first. With `loseAnswer`,
 * the next write is applied but its answer never arrives. `writes` lists each write that reached the server.
 */
function server() {
  const db = { routine: { ...routine }, endpoint: { ...endpoint }, routines: [] as Routine[], endpoints: [] as PublicWebhookEndpoint[] };
  const byKey = new Map<string, Routine>();
  const gates: (() => void)[] = [];
  const net = {
    offline: false,
    slow: false,
    loseAnswer: false,
    writes: [] as Write[],
    db,
    /** Lets the oldest held write reach the server and answer. */
    answer: async () => {
      await waitFor(() => expect(gates.length).toBeGreaterThan(0));
      await act(async () => gates.shift()!());
    },
  };
  const createdRoutine = (id: string) => db.routines.find((r) => r.id === id);
  const createdEndpoint = (id: string) => db.endpoints.find((e) => e.id === id);
  const api = fakeApi({
    "GET /api/bots": { items: [{ id: "b_atlas", name: "Atlas" }] },
    "GET /api/routines": () => ({ items: [db.routine, ...db.routines] }),
    "GET /api/webhooks": () => ({ items: [db.endpoint, ...db.endpoints] }),
    "GET /api/routines/r2": () => db.routine,
    "GET /api/webhooks/rss-watch": () => db.endpoint,
    "GET /api/routines/r2/runs": { items: [] },
    "GET /api/webhooks/rss-watch/deliveries": { items: [] },
    "POST /api/routines/describe-cron": { valid: true, description: "Every weekday at 09:00", next: [] },
    "PATCH /api/routines/r2": (r: { body: Partial<Routine> }) => (db.routine = { ...db.routine, ...r.body, updatedAt: db.routine.updatedAt + 1 }),
    "POST /api/routines": (r: { body: Partial<Routine> & { idempotencyKey?: string } }) => {
      const { idempotencyKey, ...input } = r.body;
      const earlier = idempotencyKey === undefined ? undefined : byKey.get(idempotencyKey);
      if (earlier) return earlier;
      const made = { ...routine, ...input, id: `r_new${db.routines.length + 1}` };
      db.routines.push(made);
      if (idempotencyKey !== undefined) byKey.set(idempotencyKey, made);
      return made;
    },
    "PATCH /api/webhooks/rss-watch": (r: { body: { name?: string; enabled?: boolean } }) =>
      (db.endpoint = { ...db.endpoint, name: r.body.name ?? db.endpoint.name, enabled: r.body.enabled ?? db.endpoint.enabled, updatedAt: db.endpoint.updatedAt + 1 }),
    "POST /api/webhooks": (r: { body: { name: string } }) => {
      const n = db.endpoints.length + 1;
      const made = { ...endpoint, id: `hook_new${n}`, name: r.body.name };
      db.endpoints.push(made);
      return { ...made, secret: `whsec_once_${n}` };
    },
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
      if (net.loseAnswer) {
        net.loseAnswer = false;
        await api.fetch(input, init);
        throw new TypeError("Failed to fetch");
      }
    }
    // The items the fake server made.
    const [, kind, id, sub] = path.split("/").slice(1);
    const made = kind === "routines" ? createdRoutine(id ?? "") : kind === "webhooks" ? createdEndpoint(id ?? "") : undefined;
    if (method === "GET" && made) return Response.json(sub ? { items: [] } : made);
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
 * The app's own pages on their real routes beside /computers, with the app's own query client and in
 * StrictMode as in main.tsx, so leaving unmounts the editor.
 */
function renderApp(path: string) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const route = (p: string, component: () => React.ReactNode) => createRoute({ getParentRoute: () => root, path: p, component });
  const router = createRouter({
    routeTree: root.addChildren([
      route("/routines/new", NewRoutinePage),
      route("/routines/$routineId", RoutineDetailPage),
      route("/webhooks/new", NewWebhookPage),
      route("/webhooks/$endpointId", WebhookDetailPage),
      route("/computers", () => <p>Computers</p>),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <StrictMode>
      <QueryClientProvider client={createQueryClient()}>
        <ToastProvider>
          <ViewerProvider user={testAdmin}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
  return router;
}

async function rename(user: UserEvent, to: string) {
  const name = await screen.findByLabelText("Name");
  await user.clear(name);
  await user.type(name, to);
}
const submitForm = () => fireEvent.submit(screen.getByLabelText("Name").closest("form")!);
/**
 * Submits the form directly (synthetic), as Enter does in the routine form, so a save can be asked for while
 * the Save button is busy with the previous one.
 */
async function saveWithEnter(user: UserEvent, to: string) {
  await rename(user, to);
  submitForm();
}

interface Form {
  label: string;
  path: string;
  button: "Save" | "Create";
  call: string;
  toast: string;
  fill: (user: UserEvent, name?: string) => Promise<void>;
}
const forms: Form[] = [
  { label: "routine edit", path: "/routines/r2", button: "Save", call: "PATCH /api/routines/r2", toast: "Routine saved.", fill: (u, name = "Stale") => rename(u, name) },
  {
    label: "routine create", path: "/routines/new", button: "Create", call: "POST /api/routines", toast: "Routine created.",
    fill: async (u, name = "Stale") => {
      await rename(u, name);
      await u.type(screen.getByLabelText("What the bot should do"), "Do it.");
      await u.click(screen.getByRole("radio", { name: "Manual" }));
    },
  },
  { label: "webhook edit", path: "/webhooks/rss-watch", button: "Save", call: "PATCH /api/webhooks/rss-watch", toast: "Endpoint saved.", fill: (u, name = "Stale") => rename(u, name) },
  {
    label: "webhook create", path: "/webhooks/new", button: "Create", call: "POST /api/webhooks", toast: "Endpoint created.",
    fill: async (u, name = "Stale") => {
      await rename(u, name);
      await screen.findByRole("option", { name: "RSS digest" });
      await u.selectOptions(screen.getByLabelText("Routine"), "r2");
    },
  },
];
const creates = forms.filter((f) => f.button === "Create");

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

describe.each(creates)("$label: one Create per form", (form) => {
  const made = (net: ReturnType<typeof server>) => (form.label.startsWith("routine") ? net.db.routines : net.db.endpoints);

  it("a second Create while the first is on its way makes nothing", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    renderApp(form.path);
    await form.fill(user);
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(net.writes).toHaveLength(1));
    submitForm();
    await net.answer();
    await new Promise((r) => setTimeout(r, 30));
    expect(net.writes.map((w) => w.call)).toEqual([form.call]);
    expect(made(net)).toHaveLength(1);
  });

  it("two submits in the same tick, after a failed attempt, send one Create and open what it made", async () => {
    const net = server();
    const user = userEvent.setup();
    const router = renderApp(form.path);
    await form.fill(user);
    // A first attempt fails offline. The form already shows its errors, so the next submit changes no
    // state and React does not re-render between the two submits below: both see the form as it was.
    goOffline(net);
    await user.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("alert");
    net.offline = false;
    act(() => onlineManager.setOnline(true));
    act(() => {
      submitForm();
      submitForm();
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/${form.path.split("/")[1]}/${made(net)[0]?.id}`));
    await new Promise((r) => setTimeout(r, 30));

    expect(net.writes.map((w) => w.call)).toEqual([form.call]);
    expect(made(net)).toHaveLength(1);
    await screen.findByText(form.toast);
  });

  it("a second submit after the first Create went out, before TanStack has published that it is pending, makes nothing", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    const router = renderApp(form.path);
    await form.fill(user);
    // As above, so the submits below change no React state and nothing re-renders the form between them.
    goOffline(net);
    await user.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("alert");
    net.offline = false;
    act(() => onlineManager.setOnline(true));

    // TanStack tells React a mutation is pending from a later task (setTimeout 0). Holding that task keeps
    // the form showing "not pending" while the first Create is already on the wire.
    const held: (() => void)[] = [];
    notifyManager.setScheduler((cb) => void held.push(cb));
    submitForm();
    await waitFor(() => expect(net.writes).toHaveLength(1));
    submitForm();
    notifyManager.setScheduler(tanstackScheduler);
    act(() => held.splice(0).forEach((cb) => cb()));

    await net.answer();
    await waitFor(() => expect(router.state.location.pathname).toBe(`/${form.path.split("/")[1]}/${made(net)[0]?.id}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(net.writes.map((w) => w.call)).toEqual([form.call]);
    expect(made(net)).toHaveLength(1);
  });

  it("a reopened form's Create goes out at once, beside an abandoned one still on its way", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    const router = renderApp(form.path);
    await form.fill(user, "Abandoned");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(net.writes).toHaveLength(1));
    await discardAndGoToComputers(router, user);

    void router.navigate({ to: form.path });
    await form.fill(user, "Fresh");
    await user.click(screen.getByRole("button", { name: "Create" }));
    // Sent while the abandoned Create is still held, not queued behind it.
    await waitFor(() => expect(net.writes.map((w) => w.name)).toEqual(["Abandoned", "Fresh"]));

    await net.answer();
    await net.answer();
    const fresh = await waitFor(() => {
      const item = made(net).find((m) => m.name === "Fresh");
      expect(item).toBeDefined();
      return item!;
    });
    // The reopened form moves on to what it made; the abandoned one's answer moves nobody.
    await waitFor(() => expect(router.state.location.pathname).toBe(`/${form.path.split("/")[1]}/${fresh.id}`));
    expect(made(net).map((m) => m.name).sort()).toEqual(["Abandoned", "Fresh"]);
  });

  it("a reopened form creates again after an earlier Create finished", async () => {
    const net = server();
    const user = userEvent.setup();
    const router = renderApp(form.path);
    await form.fill(user, "First");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(made(net)).toHaveLength(1));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/${form.path.split("/")[1]}/${made(net)[0]!.id}`));

    void router.navigate({ to: form.path });
    await screen.findByRole("button", { name: "Create" });
    await form.fill(user, "First");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(made(net)).toHaveLength(2));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/${form.path.split("/")[1]}/${made(net)[1]!.id}`));
  });
});

it("routine create: pressing Create again after a lost answer gets the routine the first press made", async () => {
  const net = server();
  net.loseAnswer = true;
  const user = userEvent.setup();
  const router = renderApp("/routines/new");
  await creates[0]!.fill(user);
  await user.click(screen.getByRole("button", { name: "Create" }));
  await screen.findByRole("alert");
  expect(net.db.routines).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/routines/r_new1"));
  expect(net.writes.map((w) => w.call)).toEqual(["POST /api/routines", "POST /api/routines"]);
  expect(net.db.routines).toHaveLength(1);
});

describe("webhook create: the one-time secret", () => {
  it("is shown once on the new endpoint's page after Create", async () => {
    server();
    const user = userEvent.setup();
    const router = renderApp("/webhooks/new");
    await creates[1]!.fill(user);
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks/hook_new1"));
    expect(((await screen.findByLabelText("Signing secret")) as HTMLInputElement).value).toBe("whsec_once_1");
  });

  it("answering after Discard, is neither kept nor shown, also when the endpoint is opened later", async () => {
    const net = server();
    net.slow = true;
    const user = userEvent.setup();
    const router = renderApp("/webhooks/new");
    await creates[1]!.fill(user);
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(net.writes).toHaveLength(1));
    await discardAndGoToComputers(router, user);
    await net.answer();
    await new Promise((r) => setTimeout(r, 30));

    expect(router.state.location.pathname).toBe("/computers");
    expect(peekSecret("hook_new1")).toBeUndefined();

    void router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_new1" } });
    await screen.findByDisplayValue("Stale");
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByLabelText("Signing secret")).toBeNull();
    expect(screen.queryByDisplayValue("whsec_once_1")).toBeNull();
  });
});

describe.each(forms.filter((f) => f.button === "Save"))("$label: newer edits and save order", (form) => {
  const item = (net: ReturnType<typeof server>) => (form.label.startsWith("routine") ? net.db.routine : net.db.endpoint);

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
    // The dropped save is not an error the author sees.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Discard while a second save waits behind the first: the waiting one is never sent", async () => {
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
    await new Promise((r) => setTimeout(r, 30));

    expect(net.writes).toEqual([{ call: form.call, name: "First" }]);
    expect(router.state.location.pathname).toBe("/computers");
    expect(screen.queryByText(form.toast)).toBeNull();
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
