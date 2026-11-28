import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebhookDelivery } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { credentialMode, setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { DeliveryDetails } from "./Deliveries.tsx";
import { failureTag } from "./retry.ts";

const dlv = (over: Partial<WebhookDelivery>): WebhookDelivery => ({
  id: "bad", endpointId: "hook_1", idempotencyKey: "key-bad", status: "failed", duplicateCount: 0, attempts: 5, maxAttempts: 5,
  receivedAt: 1, processedAt: 100, error: "Down",
  request: { headers: {}, contentType: "application/json", bodyBytes: 2, bodySha256: "x", bodyPreview: "{}" },
  ...over,
});

/**
 * A server whose retry route decides as the real one does
 * (apps/server/src/modules/webhooks/retry.ts): the failure named by `If-Match`
 * is retried once, a repeat of it is answered with the current delivery, and
 * a tag naming no failure of this delivery is refused with 412.
 */
function server() {
  let current = dlv({});
  const retriedFrom: string[] = [];
  let runs = 0;
  let loseNextAnswer = false;
  let spoil: "empty" | "truncated" | "stream" | null = null;
  const api = fakeApi({
    "GET /api/webhooks/hook_1/deliveries": () => ({ items: [current] }),
    "GET /api/webhooks/hook_1/deliveries/bad": () => current,
    "POST /api/webhooks/hook_1/deliveries/bad/retry": (req: { headers: Record<string, string> }) => {
      const tag = req.headers["If-Match"];
      if (current.status === "failed" && tag === failureTag(current)) {
        retriedFrom.push(tag);
        runs++;
        // The retried run fails at once.
        current = dlv({ attempts: current.attempts + 1, processedAt: current.processedAt! + 100 });
      } else if (!tag || !retriedFrom.includes(tag)) {
        return Response.json({ error: { code: "precondition_failed", message: "This delivery changed since it was shown. Refresh it to see where it stands." } }, { status: 412 });
      }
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
    runs: () => runs,
    loseNextAnswer: () => (loseNextAnswer = true),
    spoilNextAnswer: (kind: "empty" | "truncated" | "stream") => (spoil = kind),
    current: () => current,
    posts: () => api.calls.filter((c) => c.method === "POST"),
    deliveryReads: () => api.calls.filter((c) => c.method === "GET" && c.path === "/api/webhooks/hook_1/deliveries/bad"),
  };
}

describe("retry from a cross-origin app (bearer mode)", () => {
  beforeEach(() => {
    setApiBaseUrl("http://api.example");
    setSessionToken("token");
    expect(credentialMode()).toBe("bearer");
  });
  afterEach(() => {
    setApiBaseUrl(null);
    setFetch((...a) => globalThis.fetch(...a));
  });

  it("names the failure it is for, and leaves the decision to the server instead of reading first", async () => {
    const s = server();
    const user = userEvent.setup();
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={dlv({})} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/retried already, and that attempt failed too|Delivery queued again/)).toBeTruthy();
    expect(s.posts().map((c) => c.headers["If-Match"])).toEqual(['"5-100"']);
    expect(s.deliveryReads()).toHaveLength(0);
    expect(s.runs()).toBe(1);
  });

  it("repeats a retry whose answer was lost with the same tag, and the server starts nothing more", async () => {
    const s = server();
    s.loseNextAnswer();
    const user = userEvent.setup();
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={dlv({})} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("This failure was retried already, and that attempt failed too.", {}, { timeout: 3000 })).toBeTruthy();
    expect(s.posts().map((c) => c.headers["If-Match"])).toEqual(['"5-100"', '"5-100"']);
    expect(s.runs()).toBe(1);
  });

  it.each(["empty", "truncated", "stream"] as const)("repeats a retry whose 200 had a %s body, and the server starts nothing more", async (kind) => {
    const s = server();
    s.spoilNextAnswer(kind);
    const user = userEvent.setup();
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={dlv({})} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("This failure was retried already, and that attempt failed too.", {}, { timeout: 3000 })).toBeTruthy();
    expect(s.posts().map((c) => c.headers["If-Match"])).toEqual(['"5-100"', '"5-100"']);
    expect(s.runs()).toBe(1);
  });

  it("starts one run when two clients retry the same failure", async () => {
    const s = server();
    const user = userEvent.setup();
    const shown = dlv({});
    const first = renderWithProviders(<DeliveryDetails endpointId="hook_1" d={shown} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(s.runs()).toBe(1));
    first.unmount();
    // Another tab still shows the failure the first one retried.
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={shown} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("This failure was retried already, and that attempt failed too.")).toBeTruthy();
    expect(s.runs()).toBe(1);
  });

  it("shows the server's refusal for a failure it has no record of, and starts nothing", async () => {
    const s = server();
    const user = userEvent.setup();
    renderWithProviders(<DeliveryDetails endpointId="hook_1" d={dlv({ attempts: 4, processedAt: 50 })} />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/changed since it was shown/)).toBeTruthy();
    expect(s.posts()).toHaveLength(1);
    expect(s.runs()).toBe(0);
  });
});
