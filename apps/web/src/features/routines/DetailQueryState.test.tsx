import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicWebhookEndpoint, Routine } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { createQueryClient } from "../../lib/queryClient.ts";
import { qk } from "../../lib/queryKeys.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { WebhookDetailPage } from "../webhooks/WebhookEditor.tsx";
import { apiError, fakeApi } from "../computers/testApi.ts";
import { RoutineDetailPage } from "./RoutineEditor.tsx";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const routine: Routine = {
  id: "r2", name: "RSS digest", botId: "b_atlas", prompt: "Summarize the feed.", enabled: true, createdAt: 0, updatedAt: 0, createdBy: testAdmin.id,
  trigger: { type: "manual" },
};
const endpoint: PublicWebhookEndpoint = {
  id: "rss-watch", name: "RSS watch", url: "http://localhost:8802/hooks/rss-watch", hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0,
  createdBy: testAdmin.id, signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 },
  target: { type: "routine", routineId: "r2" },
};

type Mode = "ok" | "down" | "offline" | "gone" | "forbidden";

/** The detail route answers according to `state.mode`; everything the editors read around it answers normally. */
function serve(path: string, item: object, state: { mode: Mode; downCalls: number }) {
  return fakeApi({
    "GET /api/bots": { items: [{ id: "b_atlas", name: "Atlas" }] },
    "GET /api/routines": { items: [routine] },
    "GET /api/webhooks": { items: [endpoint] },
    "GET /api/routines/r2/runs": { items: [] },
    "GET /api/webhooks/rss-watch/deliveries": { items: [] },
    [`GET ${path}`]: () => {
      if (state.mode === "down") {
        state.downCalls++;
        return new Response("bad gateway", { status: 502 });
      }
      if (state.mode === "offline") {
        state.downCalls++;
        throw new TypeError("Failed to fetch");
      }
      if (state.mode === "gone") return apiError(404, "not_found", "This was deleted.");
      if (state.mode === "forbidden") return apiError(403, "not_owner", "Only its creator or an admin can see this.");
      return item;
    },
  });
}

/** The app's own query client (its retry policy is what produces three failed reads), without the backoff delay. */
function renderAt(path: string): QueryClient {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retryDelay: 0 } });
  const root = createRootRoute({ component: () => <Outlet /> });
  const routes = [
    createRoute({ getParentRoute: () => root, path: "/routines/$routineId", component: RoutineDetailPage }),
    createRoute({ getParentRoute: () => root, path: "/webhooks/$endpointId", component: WebhookDetailPage }),
    createRoute({ getParentRoute: () => root, path: "/chats", component: () => null }),
  ];
  const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: [path] }) });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return client;
}

const cases = [
  { label: "routine", path: "/routines/r2", api: "/api/routines/r2", item: routine, name: "RSS digest", key: qk.routines.detail("r2") },
  { label: "webhook endpoint", path: "/webhooks/rss-watch", api: "/api/webhooks/rss-watch", item: endpoint, name: "RSS watch", key: qk.webhooks.detail("rss-watch") },
] as const;

describe.each(cases)("$label detail page", ({ path, api, item, name, key }) => {
  async function editName(state: { mode: Mode; downCalls: number }) {
    serve(api, item, state);
    const client = renderAt(path);
    const input = await screen.findByDisplayValue(name);
    await userEvent.clear(input);
    await userEvent.type(input, "Edited name");
    return client;
  }

  it.each(["down", "offline"] as const)("keeps the editor and the draft through failed background reads (%s), and after the server is back", async (outage) => {
    const state = { mode: "ok" as Mode, downCalls: 0 };
    const client = await editName(state);
    const editor = screen.getByDisplayValue("Edited name");

    state.mode = outage;
    await act(() => client.invalidateQueries({ queryKey: key }));
    expect(state.downCalls).toBe(3);
    // The editor has status lines of its own (the Run now hint), so look for this one among them.
    await waitFor(() => expect(screen.getAllByRole("status").map((s) => s.textContent).join("\n")).toMatch(/Couldn't refresh this .*Your unsaved changes are kept/));
    expect(screen.queryByRole("alert")).toBeNull();
    // The very same input element: the editor was never unmounted.
    expect(screen.getByDisplayValue("Edited name")).toBe(editor);

    state.mode = "ok";
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText(/Couldn't refresh/)).toBeNull());
    expect(screen.getByDisplayValue("Edited name")).toBe(editor);
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);
  });

  it.each([
    ["deleted", "gone", "This was deleted."],
    ["no longer visible to this person", "forbidden", "Only its creator or an admin can see this."],
  ] as const)("replaces the editor when the item is %s", async (_, mode, message) => {
    const state = { mode: "ok" as Mode, downCalls: 0 };
    const client = await editName(state);
    state.mode = mode;
    await act(() => client.invalidateQueries({ queryKey: key }));
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    expect(screen.queryByDisplayValue("Edited name")).toBeNull();
    expect(screen.queryByText(/Couldn't refresh/)).toBeNull();
  });

  it("keeps a deleted item's error state through a later outage, and shows it again once the server has it", async () => {
    const state = { mode: "ok" as Mode, downCalls: 0 };
    const client = await editName(state);
    state.mode = "gone";
    await act(() => client.invalidateQueries({ queryKey: key }));
    await screen.findByRole("alert");

    state.mode = "down";
    await act(() => client.invalidateQueries({ queryKey: key }));
    expect(state.downCalls).toBe(3);
    // The error state now names the outage, and still no editor with the deleted item's cached copy.
    expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn't reach the Botyard server \(502\)/);
    expect(screen.queryByLabelText("Name")).toBeNull();

    state.mode = "ok";
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByDisplayValue(name)).toBeTruthy();
  });
});
