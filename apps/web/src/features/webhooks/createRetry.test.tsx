/**
 * Creating an endpoint when an answer gets lost, through the real new-endpoint
 * and endpoint pages. The regression: Create's answer was lost after the
 * server made the endpoint, Create again made a second live endpoint, and the
 * first was left with a secret nobody had.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { StrictMode, type ReactNode } from "react";
import { afterEach, expect, it } from "vitest";
import type { PublicWebhookEndpoint } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { createQueryClient } from "../../lib/queryClient.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { apiError, fakeApi } from "../computers/testApi.ts";
import { forgetSecret } from "./model.ts";
import { resetSecretStatesForTests } from "./secretState.ts";
import { NewWebhookPage, WebhookDetailPage } from "./WebhookEditor.tsx";

afterEach(() => {
  setFetch((...a) => globalThis.fetch(...a));
  for (const n of [1, 2, 3]) forgetSecret(`hook_new${n}`);
  resetSecretStatesForTests();
});

type Body = { idempotencyKey?: string; name: string; secret?: string };

/**
 * A fake server that, like the real one, remembers which endpoint each idempotency key made: the same key
 * with the same input gets that endpoint back without its secret, with other input 409. `next` decides how
 * the next create goes: "lose" applies it and loses the answer (fetch throws, as a browser's does), "503"
 * applies it and answers a gateway error, "hold" keeps it on the wire until `release()`, a Response refuses
 * it without applying it.
 */
function server() {
  const endpoints: PublicWebhookEndpoint[] = [];
  const byKey = new Map<string, { id: string; input: string }>();
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const net = { next: undefined as "lose" | "503" | "hold" | Response | undefined, posts: [] as Body[], handled: 0, endpoints, rotations: 0, release: () => release() };
  const template: Omit<PublicWebhookEndpoint, "id" | "name" | "url"> = {
    hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0, createdBy: testAdmin.id,
    signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target: { type: "routine", routineId: "rtn_1" },
  };
  const api = fakeApi({
    "GET /api/bots": { items: [{ id: "b_atlas", name: "Atlas" }] },
    "GET /api/routines": { items: [{ id: "rtn_1", name: "Draft release notes", botId: "b_atlas" }] },
    "GET /api/webhooks": () => ({ items: endpoints }),
    "POST /api/webhooks": ({ body }: { body: Body }) => {
      net.handled++;
      const { idempotencyKey, ...input } = body;
      const earlier = idempotencyKey === undefined ? undefined : byKey.get(idempotencyKey);
      if (earlier) {
        if (earlier.input !== JSON.stringify(input)) return apiError(409, "idempotency_key_conflict", "This idempotency key was already used to create a different webhook endpoint.");
        return { ...endpoints.find((e) => e.id === earlier.id)!, secretShown: false };
      }
      const n = endpoints.length + 1;
      const made = { ...template, id: `hook_new${n}`, name: input.name, url: `http://localhost:8802/hooks/hook_new${n}` };
      endpoints.push(made);
      if (idempotencyKey !== undefined) byKey.set(idempotencyKey, { id: made.id, input: JSON.stringify(input) });
      return { ...made, secret: input.secret ?? `whsec_once_${n}`, secretShown: true };
    },
  });
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "POST" && path === "/api/webhooks") {
      net.posts.push(JSON.parse(String(init!.body)) as Body);
      const next = net.next;
      net.next = undefined;
      if (next instanceof Response) return next;
      if (next === "hold") await held;
      else if (next) {
        await (await api.fetch(input, init)).body?.cancel();
        if (next === "lose") throw new TypeError("Failed to fetch");
        return apiError(503, "unavailable", "The server did not answer in time.");
      }
    }
    const [, , kind, id, sub] = path.split("/");
    const made = kind === "webhooks" ? endpoints.find((e) => e.id === id) : undefined;
    if (method === "GET" && made) return Response.json(sub ? { items: [] } : made);
    if (method === "POST" && made && sub === "rotate-secret") return Response.json({ secret: `whsec_rotated_${++net.rotations}` });
    return api.fetch(input, init);
  }) as typeof fetch);
  return net;
}

/** The app's own pages on their real routes, with the app's query client and in StrictMode as in main.tsx. */
function renderApp(path: string) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const route = (p: string, component: () => ReactNode) => createRoute({ getParentRoute: () => root, path: p, component });
  const router = createRouter({
    routeTree: root.addChildren([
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

async function fill(user: UserEvent, name = "Releases") {
  const field = await screen.findByLabelText("Name");
  await user.clear(field);
  await user.type(field, name);
  await screen.findByRole("option", { name: "Draft release notes" });
  await user.selectOptions(screen.getByLabelText("Routine"), "rtn_1");
}
const create = (user: UserEvent) => user.click(screen.getByRole("button", { name: "Create" }));
const keys = (net: { posts: Body[] }) => net.posts.map((p) => p.idempotencyKey);

it("Create again after a lost answer gets the endpoint the first press made, and offers a rotation instead of its secret", async () => {
  const net = server();
  const user = userEvent.setup();
  const router = renderApp("/webhooks/new");
  await fill(user);
  net.next = "lose";
  await create(user);
  await screen.findByRole("alert");
  expect(net.endpoints).toHaveLength(1);

  await create(user);
  await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks/hook_new1"));
  expect(net.endpoints).toHaveLength(1);
  expect(keys(net)).toHaveLength(2);
  expect(keys(net)[0]).toMatch(/^hook-create-[0-9a-f]{32}$/);
  expect(keys(net)[1]).toBe(keys(net)[0]);

  const prompt = await screen.findByRole("region", { name: "Signing secret not shown" });
  expect(within(prompt).getByText("The signing secret can't be shown")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "New signing secret" })).toBeNull();
  expect(screen.queryByLabelText("Signing secret")).toBeNull();
  expect(document.body.textContent).not.toContain("whsec_once_1");
  expect(screen.getByLabelText("Example curl command").textContent).toContain("<secret>");

  await user.click(within(prompt).getByRole("button", { name: "Rotate secret" }));
  await user.click(within(screen.getByRole("dialog", { name: "Rotate the signing secret?" })).getByRole("button", { name: "Rotate" }));
  const once = await screen.findByRole("region", { name: "New signing secret" });
  expect((within(once).getByLabelText("Signing secret") as HTMLInputElement).value).toBe("whsec_rotated_1");
  expect(screen.queryByRole("region", { name: "Signing secret not shown" })).toBeNull();
  // Dismissing the rotated secret does not bring the prompt back: a secret was shown.
  await user.click(within(once).getByRole("button", { name: "I've saved it" }));
  expect(screen.queryByRole("region", { name: "Signing secret not shown" })).toBeNull();
});

it("keeps the key after a server error, also when the form is edited, and says the earlier attempt made an endpoint", async () => {
  const net = server();
  const user = userEvent.setup();
  const router = renderApp("/webhooks/new");
  await fill(user, "Releases");
  net.next = "503";
  await create(user);
  await screen.findByRole("alert");
  await fill(user, "Releases v2");
  await create(user);
  const alert = await screen.findByText(/An earlier attempt from this form already created an endpoint/);
  expect(alert.textContent).toContain("Find it under All endpoints, or press Create again to make another one.");
  expect(keys(net)[1]).toBe(keys(net)[0]);
  expect(net.endpoints.map((e) => e.name)).toEqual(["Releases"]);

  // That answer was definite: Create again is a new create with a new key.
  await create(user);
  await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks/hook_new2"));
  expect(new Set(keys(net)).size).toBe(2);
  expect(net.endpoints.map((e) => e.name)).toEqual(["Releases", "Releases v2"]);
  expect(((await screen.findByLabelText("Signing secret")) as HTMLInputElement).value).toBe("whsec_once_2");
});

it("uses a new key after a definite refusal, and a reopened form uses its own", async () => {
  const net = server();
  const user = userEvent.setup();
  const router = renderApp("/webhooks/new");
  await fill(user);
  net.next = apiError(400, "invalid_routine", "The selected routine does not exist.");
  await create(user);
  await screen.findByText("The selected routine does not exist.");
  await create(user);
  await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks/hook_new1"));
  expect(((await screen.findByLabelText("Signing secret")) as HTMLInputElement).value).toBe("whsec_once_1");
  expect(keys(net)[1]).not.toBe(keys(net)[0]);

  void router.navigate({ to: "/webhooks/new" });
  await screen.findByRole("button", { name: "Create" });
  await fill(user);
  await create(user);
  await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks/hook_new2"));
  expect(new Set(keys(net)).size).toBe(3);
  expect(net.endpoints).toHaveLength(2);
});

it("after a lost answer, a pasted secret is still the one in use: no rotation is asked for", async () => {
  const net = server();
  const user = userEvent.setup();
  const router = renderApp("/webhooks/new");
  await fill(user);
  await user.type(screen.getByLabelText("Signing secret (optional)"), "whsec_ZnJvbS1zZW5kZXI=");
  net.next = "lose";
  await create(user);
  await screen.findByRole("alert");
  await create(user);
  await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks/hook_new1"));
  expect(net.endpoints).toHaveLength(1);
  const once = await screen.findByRole("region", { name: "New signing secret" });
  expect((within(once).getByLabelText("Signing secret") as HTMLInputElement).value).toBe("whsec_ZnJvbS1zZW5kZXI=");
  expect(screen.queryByRole("region", { name: "Signing secret not shown" })).toBeNull();
});

it("a retry that answers after Discard moves nobody and leaves no rotate prompt for a later visit", async () => {
  const net = server();
  const user = userEvent.setup();
  const router = renderApp("/webhooks/new");
  await fill(user);
  net.next = "lose";
  await create(user);
  await screen.findByRole("alert");
  net.next = "hold";
  await create(user);
  await waitFor(() => expect(net.posts).toHaveLength(2));
  void router.navigate({ to: "/computers" });
  await user.click(await screen.findByRole("button", { name: "Discard changes" }));
  await screen.findByText("Computers");

  net.release();
  // The server answers the held retry as a replay of the first press.
  await waitFor(() => expect(net.handled).toBe(2));
  await new Promise((r) => setTimeout(r, 30));
  expect(router.state.location.pathname).toBe("/computers");
  expect(net.endpoints).toHaveLength(1);

  void router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_new1" } });
  await screen.findByLabelText("Endpoint URL");
  expect(screen.queryByRole("region", { name: "Signing secret not shown" })).toBeNull();
  expect(screen.queryByRole("region", { name: "New signing secret" })).toBeNull();
});
