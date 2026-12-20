import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { WebhookDelivery } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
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

  it("repeats a retry whose answer was lost for the same failure, and names a newly shown failure in the next one", async () => {
    let failure = { attempts: 5, processedAt: 100 };
    let posts = 0;
    const api = fakeApi({
      "GET /api/webhooks/hook_1/deliveries": () => ({ items: [dlv("bad", { status: "failed", error: "Down", ...failure })] }),
      "POST /api/webhooks/hook_1/deliveries/bad/retry": () => {
        posts++;
        if (posts === 1) throw new TypeError("Failed to fetch");
        if (posts === 2) {
          // The first request did reach the server; its run already failed again.
          failure = { attempts: 6, processedAt: 200 };
          return dlv("bad", { status: "failed", error: "Down", ...failure });
        }
        return dlv("bad", { status: "received", attempts: 6 });
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<Deliveries endpointId="hook_1" />);
    const table = await screen.findByRole("table", { name: "Deliveries" });
    await user.click(within(within(table).getByText("key-bad").closest("tr")!).getByRole("button", { name: "Details" }));
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("This failure was retried already, and that attempt failed too.", {}, { timeout: 3000 })).toBeTruthy();
    const retries = () => api.calls.filter((c) => c.method === "POST").map((c) => c.headers["If-Match"]);
    expect(retries()).toEqual(['"5-100"', '"5-100"']);

    // The settled retry refreshed the list, so the newly failed state is what is shown.
    await waitFor(() => expect(api.calls.filter((c) => c.method === "GET").length).toBeGreaterThan(1));
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Delivery queued again.")).toBeTruthy();
    expect(retries()).toEqual(['"5-100"', '"5-100"', '"6-200"']);
  });
});
