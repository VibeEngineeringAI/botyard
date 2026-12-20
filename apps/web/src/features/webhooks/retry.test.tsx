import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebhookDelivery } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { credentialMode, setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { DeliveryDetails } from "./Deliveries.tsx";
import { resetUnknownRetries } from "./retry.ts";

const dlv = (over: Partial<WebhookDelivery>): WebhookDelivery => ({
  id: "bad", endpointId: "hook_1", idempotencyKey: "key-bad", status: "failed", duplicateCount: 0, attempts: 5, maxAttempts: 5,
  receivedAt: 1, processedAt: 100, error: "Down",
  request: { headers: {}, contentType: "application/json", bodyBytes: 2, bodySha256: "x", bodyPreview: "{}" },
  ...over,
});

/** A server whose retry route behaves as the real one does without `If-Match`: it retries whatever failure is current. */
function server() {
  let current = dlv({});
  let runs = 0;
  let loseNextAnswer = false;
  let spoil: "empty" | "truncated" | "stream" | null = null;
  const api = fakeApi({
    "GET /api/webhooks/hook_1/deliveries": () => ({ items: [current] }),
    "GET /api/webhooks/hook_1/deliveries/bad": () => current,
    "POST /api/webhooks/hook_1/deliveries/bad/retry": () => {
      if (current.status !== "failed") return Response.json({ error: { code: "conflict", message: "Only failed deliveries can be retried." } }, { status: 409 });
      runs++;
      // The retried run fails at once.
      current = dlv({ attempts: current.attempts + 1, processedAt: current.processedAt! + 100 });
      if (loseNextAnswer) {
        loseNextAnswer = false;
        throw new TypeError("Failed to fetch");
      }
      if (spoil) {
        const kind = spoil;
        spoil = null;
        if (kind === "empty") return new Response("", { status: 200 });
        if (kind === "truncated") return new Response(JSON.stringify(current).slice(0, 40), { status: 200, headers: { "content-type": "application/json" } });
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":"bad",'));
            controller.error(new TypeError("network error"));
          },
        });
        return new Response(body, { status: 200 });
      }
      return current;
    },
  });
  return {
    api,
    runs: () => runs,
    loseNextAnswer: () => (loseNextAnswer = true),
    spoilNextAnswer: (kind: "empty" | "truncated" | "stream") => (spoil = kind),
    current: () => current,
    posts: () => api.calls.filter((c) => c.method === "POST"),
  };
}

describe("retry from a cross-origin app (bearer mode, no If-Match)", () => {
  beforeEach(() => {
    setApiBaseUrl("http://api.example");
    setSessionToken("token");
    resetUnknownRetries();
    expect(credentialMode()).toBe("bearer");
  });
  afterEach(() => {
    setApiBaseUrl(null);
    resetUnknownRetries();
    setFetch((...a) => globalThis.fetch(...a));
  });

  it("does not repeat a lost retry from a cached row after navigating away and back, and asks before a new one", async () => {
    const s = server();
    s.loseNextAnswer();
    const user = userEvent.setup();
    const shown = dlv({});
    const first = renderWithProviders(<DeliveryDetails endpointId="hook_1" d={shown} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/Could not reach the Botyard server/)).toBeTruthy();
    // The answer was lost, but the server ran it; nothing was repeated by itself.
    expect(s.runs()).toBe(1);
    expect(s.posts()).toHaveLength(1);
    expect(s.posts()[0]!.headers["If-Match"]).toBeUndefined();
    first.unmount();

    // Back on the page, the row is still the cached failure the person saw first.
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={shown} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/may already have run/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry anyway" }));
    expect(await screen.findByText(/changed since it was shown/)).toBeTruthy();
    expect(s.runs()).toBe(1);
    expect(s.posts()).toHaveLength(1);
  });

  it("retries a failure confirmed against fresh state, and then stops asking", async () => {
    const s = server();
    const user = userEvent.setup();
    s.loseNextAnswer();
    const view = renderWithProviders(<DeliveryDetails endpointId="hook_1" d={dlv({})} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await screen.findByText(/Could not reach the Botyard server/);
    view.unmount();

    // The person now sees the failure the lost retry produced and retries it on purpose.
    const latest = s.current();
    const again = renderWithProviders(<DeliveryDetails endpointId="hook_1" d={latest} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await user.click(await screen.findByRole("button", { name: "Retry anyway" }));
    await screen.findByText(/retried already, and that attempt failed too|Delivery queued again/);
    expect(s.runs()).toBe(2);
    again.unmount();

    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={s.current()} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(s.runs()).toBe(3));
    expect(screen.queryByRole("button", { name: "Retry anyway" })).toBeNull();
  });

  it("sends nothing when a cached row is older than the delivery, even without a lost retry", async () => {
    const s = server();
    const user = userEvent.setup();
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={dlv({ attempts: 4, processedAt: 50 })} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/changed since it was shown/)).toBeTruthy();
    expect(s.posts()).toHaveLength(0);
  });

  it.each(["empty", "truncated", "stream"] as const)("treats a 200 with a %s body as an unknown outcome and asks before the next retry", async (kind) => {
    const s = server();
    s.spoilNextAnswer(kind);
    const user = userEvent.setup();
    const view = renderWithProviders(<DeliveryDetails endpointId="hook_1" d={dlv({})} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(s.posts()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText("Delivery queued again.")).toBeNull());
    expect(s.runs()).toBe(1);
    view.unmount();

    // Reopened on the failure that run produced: no immediate retry, a confirmation first.
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={s.current()} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/may already have run/)).toBeTruthy();
    expect(s.posts()).toHaveLength(1);
    expect(s.runs()).toBe(1);
  });
});
