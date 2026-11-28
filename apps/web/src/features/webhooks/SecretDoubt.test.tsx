/**
 * The "secret may have changed" warning across real route transitions: it is
 * remembered per person and endpoint for this tab (never the secret itself),
 * cleared by an acknowledged rotation, and dropped on sign-out.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { createHmac } from "node:crypto";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicUser, PublicWebhookEndpoint } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { endSession } from "../../lib/session.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { apiError, fakeApi } from "../computers/testApi.ts";
import { stashSecret } from "./model.ts";
import { resetSecretStatesForTests } from "./secretState.ts";
import { WebhookDetailPage } from "./WebhookEditor.tsx";

const endpoint: PublicWebhookEndpoint = {
  id: "hook_1", name: "GitHub releases", url: "http://localhost:8802/hooks/hook_1", hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0,
  signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target: { type: "routine", routineId: "rtn_1" },
};
const endpoint2: PublicWebhookEndpoint = { ...endpoint, id: "hook_2", name: "Stripe disputes", url: "http://localhost:8802/hooks/hook_2" };
const routes = {
  "GET /api/webhooks/hook_2": endpoint2,
  "GET /api/webhooks/hook_2/deliveries": { items: [] },
  "GET /api/bots": { items: [] },
  "GET /api/routines": { items: [{ id: "rtn_1", name: "Draft release notes", botId: "b_atlas" }] },
  "GET /api/webhooks/hook_1": endpoint,
  "GET /api/webhooks/hook_1/deliveries": { items: [] },
};
const NEXT = "whsec_next_synthetic";

afterEach(() => {
  setFetch((...a) => globalThis.fetch(...a));
  resetSecretStatesForTests();
});

let signInAs: (u: PublicUser) => void = () => {};
function renderRoutes() {
  const root = createRootRoute({
    component: function Root() {
      const [user, setUser] = useState(testAdmin);
      signInAs = setUser;
      return (
        <ViewerProvider user={user}>
          <Outlet />
        </ViewerProvider>
      );
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/chats", component: () => <p>Chats page</p> }),
      createRoute({ getParentRoute: () => root, path: "/webhooks/$endpointId", component: WebhookDetailPage }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/webhooks/hook_1"] }),
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return router;
}

const notice = () => screen.queryByRole("region", { name: "Signing secret needs rotating" });
const shown = () => screen.queryByRole("region", { name: "New signing secret" });
const testButton = () => screen.getByRole("button", { name: "Send test delivery" }) as HTMLButtonElement;
const curl = () => screen.getByLabelText("Example curl command").textContent!;

async function leaveAndReturn(router: ReturnType<typeof renderRoutes>) {
  await act(() => router.navigate({ to: "/chats" }));
  await screen.findByText("Chats page");
  await act(() => router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_1" } }));
  await screen.findByLabelText("Endpoint URL");
}

async function rotate(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Rotate secret" }));
  const dialog = screen.getByRole("dialog", { name: "Rotate the signing secret?" });
  await user.click(within(dialog).getByRole("button", { name: /^Rotate( again)?$/ }));
  return dialog;
}

describe("an unknown rotation outcome across navigation", () => {
  it("is still flagged after leaving and returning, until a rotation is acknowledged", async () => {
    let calls = 0;
    fakeApi({ ...routes, "POST /api/webhooks/hook_1/rotate-secret": () => (++calls === 1 ? apiError(504, "unavailable", "Gateway timeout") : { secret: NEXT }) });
    const user = userEvent.setup();
    const router = renderRoutes();
    const dialog = await rotate(user);
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(notice()).toBeTruthy();

    await leaveAndReturn(router);
    expect(within(notice()!).getByText("The secret may have changed")).toBeTruthy();
    expect(shown()).toBeNull();
    expect(testButton().disabled).toBe(true);
    await waitFor(() => expect(curl()).toContain("<secret>"));

    await user.click(within(notice()!).getByRole("button", { name: "Rotate again" }));
    await user.click(within(screen.getByRole("dialog", { name: "Rotate the signing secret?" })).getByRole("button", { name: "Rotate" }));
    expect((await screen.findByDisplayValue(NEXT))).toBeTruthy();
    expect(notice()).toBeNull();

    // Resolved: no warning on return, and the one-time secret is not shown again either.
    await leaveAndReturn(router);
    expect(notice()).toBeNull();
    expect(shown()).toBeNull();
    expect(screen.queryByDisplayValue(NEXT)).toBeNull();
    expect(calls).toBe(2);
  });

  it.each([
    ["commits after the page was left", () => Response.json({ secret: NEXT }), true],
    ["is lost after the page was left", () => apiError(503, "unavailable", "Unavailable"), true],
    ["is refused after the page was left", () => apiError(403, "forbidden", "Only an admin can do this."), false],
  ])("leaving mid-rotation: the warning stays when the rotation %s", async (_, answerWith, flagged) => {
    let answer: ((r: Response) => void) | undefined;
    const api = fakeApi(routes);
    setFetch(((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/rotate-secret") ? new Promise<Response>((resolve) => (answer = resolve)) : api.fetch(input, init)) as typeof fetch);
    const user = userEvent.setup();
    const router = renderRoutes();
    await rotate(user);
    await waitFor(() => expect(answer).toBeDefined());

    void router.navigate({ to: "/chats" });
    await screen.findByText(/The secret is still being rotated/);
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    await screen.findByText("Chats page");
    await act(() => router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_1" } }));
    await screen.findByLabelText("Endpoint URL");
    // Still in flight and its answer can't reach this page: the secret is unknown.
    expect(notice()).toBeTruthy();

    await act(async () => answer!(answerWith()));
    await leaveAndReturn(router);
    expect(!!notice()).toBe(flagged);
    expect(screen.queryByDisplayValue(NEXT)).toBeNull();
  });

  it("belongs to the person who saw it and is dropped on sign-out", async () => {
    fakeApi({ ...routes, "POST /api/webhooks/hook_1/rotate-secret": () => { throw new TypeError("synthetic network failure"); } });
    const user = userEvent.setup();
    const router = renderRoutes();
    const dialog = await rotate(user);
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(notice()).toBeTruthy();

    act(() => signInAs(testMember));
    await waitFor(() => expect(notice()).toBeNull());
    await leaveAndReturn(router);
    expect(notice()).toBeNull();

    act(() => signInAs(testAdmin));
    await waitFor(() => expect(notice()).toBeTruthy());

    act(() => endSession("signed-out"));
    await leaveAndReturn(router);
    expect(notice()).toBeNull();
  });
});

/** Holds rotate requests (and, if asked, test deliveries) until the test answers them, so their order can be chosen. Other routes go to the fake API. */
function holdRotations(tests: { answer: (r: Response) => void }[] = []) {
  const held: { endpointId: string; answer: (r: Response | Error) => void }[] = [];
  const api = fakeApi(routes);
  setFetch(((input: RequestInfo | URL, init?: RequestInit) => {
    if (/\/hooks\/hook_1$/.test(String(input)) && !String(input).includes("/api/")) return new Promise<Response>((resolve) => tests.push({ answer: resolve }));
    const m = /\/api\/webhooks\/([^/]+)\/rotate-secret$/.exec(String(input));
    if (!m) return api.fetch(input, init);
    return new Promise<Response>((resolve, reject) => held.push({ endpointId: m[1]!, answer: (r) => (r instanceof Error ? reject(r) : resolve(r)) }));
  }) as typeof fetch);
  return held;
}
const sigFor = (secret: string) =>
  createHmac("sha256", secret).update(JSON.stringify({ action: "published", release: { tag_name: "v1.0.0", name: "First release" } })).digest("hex");

async function leaveMidRotation(router: ReturnType<typeof renderRoutes>, user: ReturnType<typeof userEvent.setup>) {
  void router.navigate({ to: "/chats" });
  await screen.findByText(/The secret is still being rotated/);
  await user.click(screen.getByRole("button", { name: "Discard changes" }));
  await screen.findByText("Chats page");
}

describe("overlapping rotations across a remount", () => {
  const SECRET_B = "whsec_b_synthetic";
  const SECRET_C = "whsec_c_synthetic";
  const dropped = () => new TypeError("synthetic dropped response");
  const lateOk = () => Response.json({ secret: "whsec_a_synthetic" });

  it.each([
    ["B answers first, then A's answer is dropped", "B-first", dropped],
    ["B answers first, then A answers after the page that sent it is gone", "B-first", lateOk],
    ["A's answer is dropped first, then B answers", "A-first", dropped],
    ["A answers first (unseen), then B answers", "A-first", lateOk],
  ] as const)("never offers B's secret when %s", async (_, order, answerA) => {
    const held = holdRotations();
    const user = userEvent.setup();
    const router = renderRoutes();
    await rotate(user); // A
    await waitFor(() => expect(held).toHaveLength(1));
    await leaveMidRotation(router, user);
    await act(() => router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_1" } }));
    await screen.findByLabelText("Endpoint URL");
    // A is still unanswered: the returning view says so and signs nothing.
    expect(within(notice()!).getByText("A secret rotation is still waiting for an answer")).toBeTruthy();
    expect(testButton().disabled).toBe(true);

    await rotate(user); // B, overlapping A
    await waitFor(() => expect(held).toHaveLength(2));
    const [a, b] = held as [(typeof held)[0], (typeof held)[0]];
    if (order === "B-first") {
      await act(async () => b.answer(Response.json({ secret: SECRET_B })));
      expect(screen.queryByDisplayValue(SECRET_B)).toBeNull();
      expect(testButton().disabled).toBe(true);
      await act(async () => a.answer(answerA()));
    } else {
      await act(async () => a.answer(answerA()));
      expect(testButton().disabled).toBe(true);
      await act(async () => b.answer(Response.json({ secret: SECRET_B })));
    }
    // Whichever the server applied last is unknown: B is not presented as current anywhere.
    await waitFor(() => expect(within(notice()!).getByText("The secret may have changed")).toBeTruthy());
    expect(screen.queryByDisplayValue(SECRET_B)).toBeNull();
    expect(testButton().disabled).toBe(true);
    await waitFor(() => expect(curl()).toContain("<secret>"));
    expect(curl()).not.toContain(sigFor(SECRET_B));
    await leaveAndReturn(router);
    expect(within(notice()!).getByText("The secret may have changed")).toBeTruthy();

    // A rotation with nothing else in flight settles it.
    await user.click(within(notice()!).getByRole("button", { name: "Rotate again" }));
    await user.click(within(screen.getByRole("dialog", { name: "Rotate the signing secret?" })).getByRole("button", { name: "Rotate" }));
    await waitFor(() => expect(held).toHaveLength(3));
    await act(async () => held[2]!.answer(Response.json({ secret: SECRET_C })));
    expect(await screen.findByDisplayValue(SECRET_C)).toBeTruthy();
    expect(notice()).toBeNull();
    await waitFor(() => expect(curl()).toContain(sigFor(SECRET_C)));
    expect(testButton().disabled).toBe(false);
  });

  it("keeps another endpoint's rotation independent", async () => {
    const held = holdRotations();
    const user = userEvent.setup();
    const router = renderRoutes();
    await rotate(user); // A on hook_1
    await waitFor(() => expect(held).toHaveLength(1));
    await leaveMidRotation(router, user);
    await act(() => router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_2" } }));
    await screen.findByDisplayValue(endpoint2.url);
    expect(notice()).toBeNull();
    await rotate(user); // on hook_2
    await waitFor(() => expect(held).toHaveLength(2));
    expect(held[1]!.endpointId).toBe("hook_2");
    await act(async () => held[1]!.answer(Response.json({ secret: SECRET_B })));
    expect(await screen.findByDisplayValue(SECRET_B)).toBeTruthy();
    // hook_1's rotation ending (lost) does not touch hook_2's secret.
    await act(async () => held[0]!.answer(dropped()));
    expect(screen.getByDisplayValue(SECRET_B)).toBeTruthy();
    expect(notice()).toBeNull();
    await waitFor(() => expect(curl()).toContain(sigFor(SECRET_B)));
    expect(testButton().disabled).toBe(false);

    await act(() => router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_1" } }));
    await screen.findByDisplayValue(endpoint.url);
    expect(within(notice()!).getByText("The secret may have changed")).toBeTruthy();
  });
});

describe("rotations and tests that outlive the account that started them", () => {
  const SECRET_B = "whsec_b_synthetic";
  const toHook1 = (router: ReturnType<typeof renderRoutes>) => act(() => router.navigate({ to: "/webhooks/$endpointId", params: { endpointId: "hook_1" } }));

  it.each([
    ["sign-out and back in", () => act(() => endSession("signed-out"))],
    ["a switch to another account", () => act(() => signInAs(testMember))],
  ])("a rotation still in flight across %s keeps a later one from counting", async (_, change) => {
    const held = holdRotations();
    const user = userEvent.setup();
    const router = renderRoutes();
    await rotate(user); // A
    await waitFor(() => expect(held).toHaveLength(1));
    await leaveMidRotation(router, user);
    await change();
    await toHook1(router);
    await screen.findByLabelText("Endpoint URL");
    expect(within(notice()!).getByText("A secret rotation is still waiting for an answer")).toBeTruthy();
    await rotate(user); // B
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1]!.answer(Response.json({ secret: SECRET_B })));
    await act(async () => held[0]!.answer(new TypeError("synthetic dropped response")));
    await waitFor(() => expect(within(notice()!).getByText("The secret may have changed")).toBeTruthy());
    expect(screen.queryByDisplayValue(SECRET_B)).toBeNull();
    expect(testButton().disabled).toBe(true);
    expect(curl()).not.toContain(sigFor(SECRET_B));
  });

  it("a late 401 for a secret from before sign-out does not touch a newer one", async () => {
    const tests: { answer: (r: Response) => void }[] = [];
    const held = holdRotations(tests);
    const user = userEvent.setup();
    const router = renderRoutes();
    await rotate(user);
    await waitFor(() => expect(held).toHaveLength(1));
    await act(async () => held[0]!.answer(Response.json({ secret: "whsec_old_synthetic" })));
    await screen.findByDisplayValue("whsec_old_synthetic");
    await user.click(testButton());
    await waitFor(() => expect(tests).toHaveLength(1));

    act(() => endSession("signed-out"));
    await leaveAndReturn(router);
    await rotate(user);
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1]!.answer(Response.json({ secret: SECRET_B })));
    await screen.findByDisplayValue(SECRET_B);

    await act(async () => tests[0]!.answer(apiError(401, "invalid_signature", "The webhook signature is missing or invalid.")));
    expect(screen.getByDisplayValue(SECRET_B)).toBeTruthy();
    expect(notice()).toBeNull();
    expect(testButton().disabled).toBe(false);
  });

  it("a late 401 for a new endpoint's first secret, sent before sign-out, flags nothing once signed back in", async () => {
    const tests: { answer: (r: Response) => void }[] = [];
    holdRotations(tests);
    // As the create page hands it over: shown before anything else is known about the endpoint.
    stashSecret("hook_1", "whsec_created_synthetic");
    const user = userEvent.setup();
    const router = renderRoutes();
    await screen.findByDisplayValue("whsec_created_synthetic");
    await user.click(testButton());
    await waitFor(() => expect(tests).toHaveLength(1));

    act(() => endSession("signed-out"));
    await leaveAndReturn(router);
    expect(screen.queryByDisplayValue("whsec_created_synthetic")).toBeNull();
    expect(notice()).toBeNull();

    await act(async () => tests[0]!.answer(apiError(401, "invalid_signature", "The webhook signature is missing or invalid.")));
    expect(notice()).toBeNull();
  });

  it("a 401 that arrives after an account switch is recorded for the account that sent the test", async () => {
    const tests: { answer: (r: Response) => void }[] = [];
    const held = holdRotations(tests);
    const user = userEvent.setup();
    renderRoutes();
    await rotate(user);
    await waitFor(() => expect(held).toHaveLength(1));
    await act(async () => held[0]!.answer(Response.json({ secret: "whsec_old_synthetic" })));
    await screen.findByDisplayValue("whsec_old_synthetic");
    await user.click(testButton());
    await waitFor(() => expect(tests).toHaveLength(1));

    act(() => signInAs(testMember));
    await act(async () => tests[0]!.answer(apiError(401, "invalid_signature", "The webhook signature is missing or invalid.")));
    expect(notice()).toBeNull();
    act(() => signInAs(testAdmin));
    await waitFor(() => expect(within(notice()!).getByText("The secret shown here is no longer current")).toBeTruthy());
  });
});

