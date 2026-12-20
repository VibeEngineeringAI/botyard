import { focusManager, QueryClient } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebhookDelivery } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { applyEventToCache, restartEventStream, shouldRefetchOnFocus, useWorkspaceEvents } from "../../lib/events.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { Deliveries } from "./Deliveries.tsx";
import { deliveryStatusView } from "./model.ts";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const dlv = (id: string, over: Partial<WebhookDelivery>): WebhookDelivery => ({
  id, endpointId: "hook_1", idempotencyKey: `key-${id}`, status: "processed", duplicateCount: 0, attempts: 1, maxAttempts: 5, receivedAt: Date.now(),
  request: { headers: { "content-type": "application/json", "x-github-delivery": `key-${id}`, "x-hub-signature-256": "[redacted]" }, contentType: "application/json", bodyBytes: 40, bodySha256: "x", bodyPreview: '{"action":"published"}' },
  ...over,
});

describe("delivery states", () => {
  it("labels every status, with attempts for retries", () => {
    expect(deliveryStatusView({ status: "received", attempts: 0, maxAttempts: 5 }).label).toBe("Received");
    expect(deliveryStatusView({ status: "processing", attempts: 1, maxAttempts: 5 })).toMatchObject({ label: "Processing", tone: "busy" });
    expect(deliveryStatusView({ status: "processed", attempts: 1, maxAttempts: 5 })).toMatchObject({ label: "Processed", tone: "ready" });
    expect(deliveryStatusView({ status: "retrying", attempts: 2, maxAttempts: 5 })).toMatchObject({ label: "Retrying 2/5", tone: "busy" });
    expect(deliveryStatusView({ status: "failed", attempts: 5, maxAttempts: 5 })).toMatchObject({ label: "Failed", tone: "danger" });
  });
});

describe("Deliveries", () => {
  it("marks duplicates distinctly, expands details, retries failed ones and pages", async () => {
    const api = fakeApi({
      "GET /api/webhooks/hook_1/deliveries": (r: { query: URLSearchParams }) =>
        r.query.get("cursor") === "c2"
          ? { items: [dlv("old", { receivedAt: 1, result: { ok: true, conversationId: "expired" } })] }
          : {
              items: [
                dlv("dup", { duplicateCount: 2, result: { ok: true, runId: "run_9", conversationId: "conv_9", summary: "Drafted the notes." } }),
                dlv("retry", { status: "retrying", attempts: 2, nextAttemptAt: Date.now() + 90_000 }),
                dlv("bad", { status: "failed", attempts: 5, error: "Routine not found" }),
              ],
              cursor: "c2",
            },
      "POST /api/webhooks/hook_1/deliveries/bad/retry": dlv("bad", { status: "received" }),
    });
    const user = userEvent.setup();
    renderWithProviders(<Deliveries endpointId="hook_1" />);
    const table = await screen.findByRole("table", { name: "Deliveries" });
    const row = (key: string) => within(table).getByText(key).closest("tr")!;

    expect(within(row("key-dup")).getByText("Processed")).toBeTruthy();
    expect(within(row("key-dup")).getByText("Duplicate × 2")).toBeTruthy();
    expect(within(row("key-retry")).getByText("Retrying 2/5")).toBeTruthy();
    expect(within(row("key-retry")).getByText(/next in 1m (29|30)s/)).toBeTruthy();
    expect(within(row("key-bad")).queryByText(/Duplicate/)).toBeNull();

    await user.click(within(row("key-dup")).getByRole("button", { name: "Details" }));
    const req = screen.getByLabelText("Request headers and body");
    expect(req.textContent).toContain("x-hub-signature-256: [redacted]");
    expect(req.textContent).toContain('"action": "published"');
    expect(screen.getByText("Drafted the notes.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open conversation" })).toBeTruthy();
    expect(screen.getByText(/2 repeats of this key/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    await user.click(within(row("key-bad")).getByRole("button", { name: "Details" }));
    expect(screen.getByText("Routine not found")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Delivery queued again.")).toBeTruthy();
    expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/bad/retry"))).toBe(true);

    await user.click(screen.getByRole("button", { name: "Load older deliveries" }));
    await within(table).findByText("key-old");
    await user.click(within(row("key-old")).getByRole("button", { name: "Details" }));
    expect(screen.getByText("Conversation deleted after 30 days")).toBeTruthy();
    expect(within(screen.getByText("Conversation deleted after 30 days").closest("tr")!).queryByRole("link")).toBeNull();
  });

  it("filters to deliveries that had duplicates", async () => {
    fakeApi({ "GET /api/webhooks/hook_1/deliveries": { items: [dlv("dup", { duplicateCount: 1 }), dlv("one", {})] } });
    const user = userEvent.setup();
    renderWithProviders(<Deliveries endpointId="hook_1" />);
    await screen.findByText("key-one");
    await user.selectOptions(screen.getByLabelText("Filter deliveries"), "duplicates");
    expect(screen.queryByText("key-one")).toBeNull();
    expect(screen.getByText("Duplicate × 1")).toBeTruthy();
  });
});

describe("Deliveries under a steady stream of delivery events", () => {
  afterEach(() => vi.useRealTimers());

  /**
   * The server takes 300 ms per GET while a delivery arrives every 200 ms. Each
   * response lists the deliveries received when the GET started.
   */
  async function run({ hidden = false } = {}) {
    vi.useFakeTimers();
    let received = 1;
    const gets: number[] = [];
    setFetch(async () => {
      const count = received;
      gets.push(count);
      await new Promise((r) => setTimeout(r, 300));
      return Response.json({ items: Array.from({ length: count }, (_, i) => dlv(`n${count - 1 - i}`, { idempotencyKey: `delivery-${count - 1 - i}` })) });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 } } });
    renderWithProviders(<Deliveries endpointId="hook_1" />, client);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(screen.getByText("delivery-0")).toBeTruthy();
    if (hidden) focusManager.setFocused(false);
    const newestShown: string[] = [];
    for (let i = 0; i < 50; i++) {
      received++;
      applyEventToCache(client, { type: "webhook.delivery", endpointId: "hook_1", deliveryId: `n${received - 1}`, status: "received" });
      await act(() => vi.advanceTimersByTimeAsync(200));
      newestShown.push(screen.getAllByText(/^delivery-\d+$/)[0]!.textContent!);
    }
    const duringTraffic = new Set(newestShown);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    focusManager.setFocused(undefined);
    return { gets, duringTraffic, final: screen.getAllByText(/^delivery-\d+$/)[0]!.textContent };
  }

  it.each([false, true])("shows progress during traffic with bounded requests and a trailing refresh (hidden: %s)", async (hidden) => {
    const { gets, duringTraffic, final } = await run({ hidden });
    // Progress is visible while events keep coming, not only once they stop.
    expect(duringTraffic.size).toBeGreaterThan(10);
    expect(duringTraffic.has("delivery-0")).toBe(true);
    // At most one GET in flight: 10 s of traffic at 300 ms each, plus the first load and one trailing refresh.
    expect(gets.length).toBeLessThanOrEqual(Math.ceil(10_000 / 300) + 2);
    // The trailing refresh picks up the last delivery.
    expect(final).toBe("delivery-50");
    expect(gets.at(-1)).toBe(51);
  });
});

describe("Load older deliveries while the list refreshes", () => {
  /**
   * Each GET takes 500 ms. Newer deliveries arrive at the top; the older page
   * is fixed. Also serves a silent event stream for useWorkspaceEvents.
   */
  function server() {
    let newest = 1;
    const gets: string[] = [];
    let streams = 0;
    setFetch(async (input, init) => {
      const url = new URL(String(input), "http://test");
      if (url.pathname === "/api/events") {
        streams++;
        const signal = init!.signal!;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      const cursor = url.searchParams.get("cursor");
      gets.push(cursor ?? "first");
      const top = newest;
      await new Promise((r) => setTimeout(r, 500));
      return Response.json(
        cursor === "older"
          ? { items: [dlv("old", { idempotencyKey: "delivery-old" })] }
          : { items: [dlv(`top${top}`, { idempotencyKey: `delivery-new-${top}` })], cursor: "older" },
      );
    });
    return { gets, streams: () => streams, arrive: () => ++newest };
  }

  const shownKeys = () => screen.queryAllByText(/^delivery-/).map((e) => e.textContent);

  afterEach(() => vi.useRealTimers());

  it("keeps the older page when a delivery event arrives during the read, then refreshes both pages", async () => {
    vi.useFakeTimers();
    const s = server();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 } } });
    renderWithProviders(<Deliveries endpointId="hook_1" />, client);
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(shownKeys()).toEqual(["delivery-new-1"]);
    act(() => screen.getByRole("button", { name: "Load older deliveries" }).click());
    await act(() => vi.advanceTimersByTimeAsync(100));
    s.arrive();
    applyEventToCache(client, { type: "webhook.delivery", endpointId: "hook_1", deliveryId: "top2", status: "received" });
    await act(() => vi.advanceTimersByTimeAsync(450));
    // One click is enough: the older page is shown as soon as its answer arrives, below the current view.
    expect(shownKeys()).toEqual(["delivery-new-1", "delivery-old"]);
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    // Then one trailing refresh of both pages brings in the new delivery and keeps the older page.
    expect(shownKeys()).toEqual(["delivery-new-2", "delivery-old"]);
    expect(s.gets).toEqual(["first", "older", "first", "older"]);
  });

  it("keeps the older page when the event stream reconnects during the read", async () => {
    const s = server();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 } } });
    function Live() {
      useWorkspaceEvents();
      return <Deliveries endpointId="hook_1" />;
    }
    const { unmount } = renderWithProviders(<Live />, client);
    try {
      await screen.findByText("delivery-new-1", {}, { timeout: 2_000 });
      await vi.waitFor(() => expect(shouldRefetchOnFocus()).toBe(false));
      act(() => screen.getByRole("button", { name: "Load older deliveries" }).click());
      await new Promise((r) => setTimeout(r, 100));
      s.arrive();
      act(() => restartEventStream(true));
      await vi.waitFor(() => expect(s.streams()).toBe(2));
      await screen.findByText("delivery-old", {}, { timeout: 2_000 });
      expect(shownKeys()).toEqual(["delivery-new-1", "delivery-old"]);
      // The reconnect's refresh follows the page read and keeps both pages.
      await screen.findByText("delivery-new-2", {}, { timeout: 2_000 });
      expect(shownKeys()).toEqual(["delivery-new-2", "delivery-old"]);
      expect(s.gets).toEqual(["first", "older", "first", "older"]);
    } finally {
      unmount();
    }
  });
});
