import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Routine } from "@botyard/core";
import { ApiError, setFetch } from "../../lib/api.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { ToastProvider } from "../../ui/index.ts";
import { apiError, fakeApi, type FakeRequest } from "../computers/testApi.ts";
import { createKeys } from "./createRoutine.ts";
import { RoutineEditor } from "./RoutineEditor.tsx";

afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

const bots = { items: [{ id: "b_atlas", name: "Atlas", role: "Research", color: "#3867C8", glyph: "circle", computer: { enabled: true } }] };
const describe1 = { valid: true, description: "Every minute", next: [1, 2, 3, 4, 5].map((i) => i * 60_000) };
const created = (body: object): Routine => ({
  id: "rtn_new", name: "", botId: "b_atlas", prompt: "", enabled: true, createdAt: 0, updatedAt: 0, createdBy: testAdmin.id,
  trigger: { type: "manual" }, ...body,
});
const input = { name: "Pulse", botId: "b", prompt: "p", trigger: { type: "manual" as const } };

describe("createKeys", () => {
  it("keeps a key while the outcome is unknown and the input is the same", () => {
    const keys = createKeys();
    const first = keys.keyFor(input);
    expect(first).toMatch(/^rtn-create-[0-9a-f]{32}$/);
    for (const [status, code] of [[0, "network"], [502, "bad_gateway"], [408, "timeout"]] as const) {
      keys.failed(new ApiError(status, code, "No answer."), input);
      expect(keys.keyFor(input)).toBe(first);
    }
    // A different routine is a different request.
    const other = { ...input, name: "Other" };
    const otherKey = keys.keyFor(other);
    expect(otherKey).not.toBe(first);
    // A late refusal of the earlier input leaves the key of the one still in doubt alone.
    keys.failed(new ApiError(409, "bot_archived", "Atlas is archived."), input);
    expect(keys.keyFor(other)).toBe(otherKey);
    // The server refused it: nothing was made, so the next attempt starts afresh.
    keys.failed(new ApiError(409, "bot_archived", "Atlas is archived."), other);
    expect(keys.keyFor(other)).not.toBe(otherKey);
  });

  it("gives separate forms separate keys", () => {
    expect(createKeys().keyFor(input)).not.toBe(createKeys().keyFor(input));
  });
});

describe("creating from the editor", () => {
  async function fillAndCreate(user: ReturnType<typeof userEvent.setup>) {
    await user.type(await screen.findByLabelText("Name"), "Pulse");
    await user.type(screen.getByLabelText("What the bot should do"), "Check in.");
    await user.click(screen.getByRole("radio", { name: "Manual" }));
    await user.click(screen.getByRole("button", { name: "Create" }));
  }
  const posts = (calls: FakeRequest[]) => calls.filter((c) => c.method === "POST" && c.path === "/api/routines").map((c) => c.body as { idempotencyKey: string });

  it("retries a create whose answer was lost under the same key", async () => {
    let attempt = 0;
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe1,
      "POST /api/routines": (r: FakeRequest) => {
        // The server made the routine, but the connection dropped before the answer arrived.
        if (attempt++ === 0) throw new TypeError("Failed to fetch");
        return created(r.body as object);
      },
    });
    const user = userEvent.setup();
    const { router } = renderWithProviders(<RoutineEditor />);
    await fillAndCreate(user);
    expect(await screen.findByText(/Could not reach the Botyard server/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/routines/rtn_new"));
    const [first, retry] = posts(api.calls);
    expect(first!.idempotencyKey).toMatch(/^rtn-create-/);
    expect(retry!.idempotencyKey).toBe(first!.idempotencyKey);
    expect(api.calls.some((c) => "Idempotency-Key" in c.headers || "idempotency-key" in c.headers)).toBe(false);
  });

  it("uses a new key after the server refused the request", async () => {
    let attempt = 0;
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe1,
      "POST /api/routines": (r: FakeRequest) =>
        attempt++ === 0 ? apiError(409, "too_many_routines", "You already have 50 routines.") : created(r.body as object),
    });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor />);
    await fillAndCreate(user);
    expect(await screen.findByText("You already have 50 routines.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(posts(api.calls)).toHaveLength(2));
    const [first, second] = posts(api.calls);
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });
});

describe("creating offline", () => {
  /** A fake server behind a network that can be cut. `attempts` are the keys the form tried; `reached` those the server got. */
  function network() {
    const net = { offline: false, attempts: [] as string[], reached: [] as string[] };
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "POST /api/routines/describe-cron": describe1,
      "POST /api/routines": (r: FakeRequest) => created(r.body as object),
    });
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const isCreate = init?.method === "POST" && new URL(String(input), "http://test").pathname === "/api/routines";
      const key = isCreate ? (JSON.parse(String(init!.body)) as { idempotencyKey: string }).idempotencyKey : undefined;
      if (key) net.attempts.push(key);
      if (net.offline) throw new TypeError("Failed to fetch");
      if (key) net.reached.push(key);
      return api.fetch(input, init);
    }) as typeof fetch);
    return {
      net,
      offline: () => { net.offline = true; onlineManager.setOnline(false); },
      online: () => { net.offline = false; act(() => onlineManager.setOnline(true)); },
    };
  }

  /** The editor on its own route next to /computers, so leaving really unmounts it. */
  function renderRoutes() {
    const root = createRootRoute({ component: () => <Outlet /> });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/routines/new", component: () => <RoutineEditor /> }),
        createRoute({ getParentRoute: () => root, path: "/routines/$routineId", component: () => <p>Routine page</p> }),
        createRoute({ getParentRoute: () => root, path: "/computers", component: () => <p>Computers</p> }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/routines/new"] }),
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <ViewerProvider user={testAdmin}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    return { router };
  }

  async function fillAndCreate(user: ReturnType<typeof userEvent.setup>) {
    await user.type(await screen.findByLabelText("Name"), "Pulse");
    await user.type(screen.getByLabelText("What the bot should do"), "Check in.");
    await user.click(screen.getByRole("radio", { name: "Manual" }));
    await user.click(screen.getByRole("button", { name: "Create" }));
  }

  it("sends nothing and stays put on reconnect after Create, Discard and leaving", async () => {
    const { net, offline, online } = network();
    const user = userEvent.setup();
    const { router } = renderRoutes();
    await screen.findByLabelText("Name");
    offline();
    await fillAndCreate(user);
    // It fails now, in the form, instead of waiting for the network.
    expect(await screen.findByText(/Could not reach the Botyard server/)).toBeTruthy();

    void router.navigate({ to: "/computers" });
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    await screen.findByText("Computers");
    online();
    await new Promise((r) => setTimeout(r, 50));

    expect(net.attempts).toHaveLength(1);
    expect(net.reached).toEqual([]);
    expect(router.state.location.pathname).toBe("/computers");
  });

  it("keeps the key of a create tried offline when the author stays and tries again", async () => {
    const { net, offline, online } = network();
    const user = userEvent.setup();
    const { router } = renderRoutes();
    await screen.findByLabelText("Name");
    offline();
    await fillAndCreate(user);
    await screen.findByText(/Could not reach the Botyard server/);
    online();
    await new Promise((r) => setTimeout(r, 50));
    // Reconnecting alone sends nothing; the author decides.
    expect(net.reached).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByText("Routine page");
    expect(router.state.location.pathname).toBe("/routines/rtn_new");
    expect(net.reached).toEqual([net.attempts[0]]);
  });
});
