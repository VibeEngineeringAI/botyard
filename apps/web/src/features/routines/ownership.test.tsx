import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicUser, PublicWebhookEndpoint, Routine, RoutineRun, WebhookDelivery } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { WebhookEditor } from "../webhooks/WebhookEditor.tsx";
import { WebhooksPage } from "../webhooks/WebhooksPage.tsx";
import { RoutineEditor } from "./RoutineEditor.tsx";
import { RoutinesPage } from "./RoutinesPage.tsx";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const sam: PublicUser = { ...testMember, id: "u_sam", name: "Sam Reyes", email: "sam@example.com" };
const bots = { items: [{ id: "b_atlas", name: "Atlas", role: "Research", color: "#3867C8", glyph: "circle", computer: { enabled: true } }] };
const routine = (id: string, name: string, createdBy?: string, over: Partial<Routine> = {}): Routine => ({
  id, name, botId: "b_atlas", prompt: "Summarize.", enabled: true, createdAt: 0, updatedAt: 0, createdBy,
  trigger: { type: "manual" }, ...over,
});
const endpoint = (id: string, name: string, createdBy?: string, over: Partial<PublicWebhookEndpoint> = {}): PublicWebhookEndpoint => ({
  id, name, url: `http://localhost/hooks/${id}`, hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0, createdBy,
  signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target: { type: "bot", botId: "b_atlas", promptTemplate: "{{payload}}" }, ...over,
});

describe("routine and endpoint lists", () => {
  it.each([
    ["/routines", true], ["/routines", false], ["/webhooks", true], ["/webhooks", false],
  ] as const)("selects the first visible row at %s only on desktop (desktop=%s)", async (path, desktop) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: desktop && query === "(min-width: 900px)", addEventListener() {}, removeEventListener() {},
    }));
    try {
      fakeApi({
        "GET /api/routines": { items: [routine("a", "A", sam.id), routine("z", "Z", testAdmin.id), routine("b", "B", testAdmin.id)] },
        "GET /api/webhooks": { items: [endpoint("a", "A", sam.id), endpoint("z", "Z", testAdmin.id), endpoint("b", "B", testAdmin.id)] },
        "GET /api/bots": bots, "GET /api/users": { items: [testAdmin, sam] },
      });
      const { router } = renderWithProviders(path === "/routines" ? <RoutinesPage /> : <WebhooksPage />, undefined, { path });
      await screen.findByRole("link", { name: /^B( |$)/ });
      expect(router.state.location.pathname).toBe(desktop ? path + "/b" : path);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a member their own list, with no creator lines and no request for people", async () => {
    const api = fakeApi({ "GET /api/routines": { items: [routine("r1", "My digest", testMember.id)] }, "GET /api/webhooks": { items: [] }, "GET /api/bots": bots });
    renderWithProviders(<RoutinesPage />, undefined, { viewer: testMember });
    expect(await screen.findByRole("link", { name: "My digest" })).toBeTruthy();
    expect(screen.queryByText("Other people's")).toBeNull();
    expect(screen.queryByText(/Created by/)).toBeNull();
    expect(api.calls.some((c) => c.path === "/api/users")).toBe(false);
  });

  it("splits an admin's list into theirs and other people's, naming the creator", async () => {
    fakeApi({
      "GET /api/routines": { items: [routine("r1", "Ops sweep", testAdmin.id), routine("r2", "Sam's digest", sam.id), routine("r3", "Legacy job")] },
      "GET /api/webhooks": { items: [] },
      "GET /api/bots": bots,
      "GET /api/users": { items: [testAdmin, sam] },
    });
    renderWithProviders(<RoutinesPage />);
    const yours = await screen.findByRole("list", { name: "Your routines" });
    expect(within(yours).getByRole("link", { name: "Ops sweep" })).toBeTruthy();
    const others = screen.getByRole("list", { name: "Other people's routines" });
    expect(await within(others).findByText("Created by Sam Reyes")).toBeTruthy();
    expect(within(others).getByText("Created by no one recorded (created before accounts)")).toBeTruthy();
  });

  it("does the same for webhook endpoints", async () => {
    fakeApi({
      "GET /api/webhooks": { items: [endpoint("h1", "Mine", testAdmin.id), endpoint("h2", "Sam's hook", sam.id)] },
      "GET /api/routines": { items: [] },
      "GET /api/bots": bots,
      "GET /api/users": { items: [testAdmin, sam] },
    });
    renderWithProviders(<WebhooksPage />);
    const others = await screen.findByRole("list", { name: "Other people's endpoints" });
    expect(await within(others).findByText("Created by Sam Reyes")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Your endpoints" })).queryByText(/Created by/)).toBeNull();
  });
});

describe("an admin viewing someone else's routine", () => {
  const run: RoutineRun = {
    id: "run_1", routineId: "r2", botId: "b_atlas", status: "succeeded", trigger: "manual", dedupeKey: "k",
    queuedAt: Date.UTC(2026, 10, 20, 9), startedAt: Date.UTC(2026, 10, 20, 9), finishedAt: Date.UTC(2026, 10, 20, 9, 1), conversationId: "conv_sams",
  };

  it("shows metadata only: who made it, no result, no conversation link, and leaves the hidden prompt alone", async () => {
    const api = fakeApi({
      "GET /api/bots": bots,
      "GET /api/webhooks": { items: [] },
      "GET /api/users": { items: [testAdmin, sam] },
      "GET /api/routines/r2/runs": { items: [run] },
      "PATCH /api/routines/r2": (r: { body: object }) => ({ ...routine("r2", "Renamed", sam.id, { prompt: "" }), ...r.body }),
    });
    const user = userEvent.setup();
    renderWithProviders(<RoutineEditor routine={routine("r2", "Sam's digest", sam.id, { prompt: "" })} />);
    const note = await screen.findByRole("note");
    await waitFor(() => expect(note.textContent).toMatch(/Created by Sam Reyes\. As an admin you can change or delete this routine/));
    expect(screen.getByText(/Only Sam Reyes can read what this routine tells the bot/)).toBeTruthy();
    const table = await screen.findByRole("table");
    expect(within(table).getAllByText("Visible to its creator only").length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Open conversation" })).toBeNull();

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Renamed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(api.calls.find((c) => c.method === "PATCH")!.body).not.toHaveProperty("prompt");
  });

  it("keeps the conversation link and result on the admin's own routine", async () => {
    fakeApi({ "GET /api/bots": bots, "GET /api/webhooks": { items: [] }, "GET /api/users": { items: [testAdmin] }, "GET /api/routines/r1/runs": { items: [{ ...run, routineId: "r1", finishedAt: Date.now(), resultPreview: "All good." }] } });
    renderWithProviders(<RoutineEditor routine={routine("r1", "Ops sweep", testAdmin.id)} />);
    expect((await screen.findAllByRole("link", { name: "Open conversation" })).length).toBeGreaterThan(0);
    expect(screen.queryByRole("note")).toBeNull();
  });
});

describe("unsigned webhook endpoints", () => {
  const routes = { "GET /api/bots": bots, "GET /api/routines": { items: [] }, "GET /api/users": { items: [testAdmin] } };

  it("are not offered to members", async () => {
    fakeApi(routes);
    renderWithProviders(<WebhookEditor />, undefined, { viewer: testMember });
    expect(await screen.findByRole("radio", { name: "GitHub" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "None" })).toBeNull();
    expect(screen.getByText("Endpoints without a signature can only be set up by an admin.")).toBeTruthy();
  });

  it("are offered to admins with a warning", async () => {
    fakeApi(routes);
    const user = userEvent.setup();
    renderWithProviders(<WebhookEditor />);
    await user.click(await screen.findByRole("radio", { name: "None" }));
    expect(screen.getByRole("alert").textContent).toMatch(/Anyone who knows the URL can make the bot act\./);
  });
});

describe("someone else's deliveries", () => {
  it("show an admin the headers but not the body, result or conversation", async () => {
    const delivery = {
      id: "d1", endpointId: "h2", idempotencyKey: "key-1", status: "processed", attempts: 1, duplicateCount: 0, receivedAt: Date.UTC(2026, 10, 20),
      request: { headers: { "content-type": "application/json" }, contentType: "application/json", bodyBytes: 40, bodySha256: "x" },
      result: { ok: true, conversationId: "conv_sams" },
    } as unknown as WebhookDelivery;
    fakeApi({ "GET /api/bots": bots, "GET /api/routines": { items: [] }, "GET /api/users": { items: [testAdmin, sam] }, "GET /api/webhooks/h2/deliveries": { items: [delivery] } });
    const user = userEvent.setup();
    renderWithProviders(<WebhookEditor endpoint={endpoint("h2", "Sam's hook", sam.id)} />);
    const note = await screen.findByRole("note");
    await waitFor(() => expect(note.textContent).toMatch(/Created by Sam Reyes/));
    await user.click(await screen.findByRole("button", { name: "Details" }));
    expect(screen.getByText("The body is visible only to the person who created this endpoint.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open conversation" })).toBeNull();
  });
});
