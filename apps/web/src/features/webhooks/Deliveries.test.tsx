import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { WebhookDelivery } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { Deliveries } from "./Deliveries.tsx";
import { bodyPreviewView, deliveryStatusView } from "./model.ts";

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

/** The request fields as the server stores them (apps/server/src/modules/webhooks/ingest.ts). */
const stored = (raw: Buffer, contentType = "application/json") => ({
  headers: { "content-type": contentType }, contentType, bodyBytes: raw.length, bodySha256: "x", bodyPreview: raw.toString().slice(0, 2000),
});

describe("bodyPreviewView", () => {
  it("shows a whole non-ASCII body as whole, though it has more bytes than characters", () => {
    const req = stored(Buffer.from('{"title":"Café ☕ 日本語 🎉"}'));
    expect(req.bodyBytes).toBeGreaterThan(req.bodyPreview.length);
    expect(bodyPreviewView(req)).toEqual({ kind: "shown", text: req.bodyPreview, cut: "no" });
    // Exactly at the cut and still whole.
    expect(bodyPreviewView(stored(Buffer.from("é".repeat(2000)), "text/plain"))).toMatchObject({ cut: "no" });
    // The server keeps a byte-order mark as U+FEFF.
    expect(bodyPreviewView(stored(Buffer.from("\uFEFF" + "é".repeat(1999)), "text/plain"))).toMatchObject({ cut: "no" });
  });

  it("marks a body cut at the preview limit, ASCII or not", () => {
    expect(bodyPreviewView(stored(Buffer.from("a".repeat(2001)), "text/plain"))).toMatchObject({ kind: "shown", cut: "yes" });
    expect(bodyPreviewView(stored(Buffer.from("é".repeat(2001)), "text/plain"))).toMatchObject({ kind: "shown", cut: "yes" });
    // The cut can split an emoji's surrogate pair.
    expect(bodyPreviewView(stored(Buffer.from("a".repeat(1999) + "🎉🎉"), "text/plain"))).toMatchObject({ kind: "shown", cut: "yes" });
  });

  it("says when bytes that are not UTF-8 make the cut unknowable, and decides when they do not", () => {
    const raw = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p))));
    // Whole: 2000 bytes, though the U+FFFD re-encodes as 3. No smaller source fits, so it is provably all of it.
    expect(bodyPreviewView(stored(raw("a".repeat(1999), [0xff]), "text/plain"))).toMatchObject({ cut: "no" });
    // Whole, but the U+FFFD from an unfinished 2-byte sequence could equally be one byte of a longer, cut body.
    expect(bodyPreviewView(stored(raw("a".repeat(1999), [0xe2, 0x82]), "text/plain"))).toMatchObject({ cut: "maybe" });
    // Cut by two characters, with the same sizes as a whole body.
    expect(bodyPreviewView(stored(raw([0xff], "a".repeat(2001)), "text/plain"))).toMatchObject({ cut: "maybe" });
    // More bytes than the preview could hold at most: cut.
    expect(bodyPreviewView(stored(raw([0xff], "a".repeat(3000)), "text/plain"))).toMatchObject({ cut: "yes" });
    // Shorter than the cut is whole whatever the bytes.
    expect(bodyPreviewView(stored(raw([0xff, 0xfe], "abc"), "text/plain"))).toMatchObject({ cut: "no" });
  });

  it("tells a withheld body from an empty one", () => {
    expect(bodyPreviewView({ bodyBytes: 40, bodyPreview: "" })).toEqual({ kind: "withheld" });
    expect(bodyPreviewView({ bodyBytes: 40 } as never)).toEqual({ kind: "withheld" });
    expect(bodyPreviewView({ bodyBytes: 0, bodyPreview: "" })).toEqual({ kind: "empty" });
  });
});

describe("DeliveryDetails body", () => {
  const show = async (request: WebhookDelivery["request"], othersItem = false) => {
    fakeApi({ "GET /api/webhooks/hook_1/deliveries": { items: [dlv("x", { request })] } });
    const user = userEvent.setup();
    renderWithProviders(<Deliveries endpointId="hook_1" othersItem={othersItem} />);
    await user.click(await screen.findByRole("button", { name: "Details" }));
    return screen.getByLabelText("Request headers and body").textContent!;
  };

  it("does not call a complete non-ASCII payload truncated", async () => {
    const text = await show(stored(Buffer.from('{"title":"Café ☕ 日本語 🎉"}')));
    expect(text).toContain('"title": "Café ☕ 日本語 🎉"');
    expect(text).not.toMatch(/characters .*shown/);
  });

  it("says how much of a long payload is shown", async () => {
    const text = await show(stored(Buffer.from("é".repeat(3000)), "text/plain"));
    expect(text).toContain("… first 2,000 characters of 5.9 KiB shown");
  });

  it("says a binary payload at the cut may continue", async () => {
    const text = await show(stored(Buffer.concat([Buffer.from([0xff]), Buffer.from("a".repeat(2001))]), "application/octet-stream"));
    expect(text).toContain("… first 2,000 characters shown; the body has bytes that are not text, so it may continue");
  });

  it("shows an admin that someone else's body is withheld, not empty", async () => {
    const text = await show({ ...stored(Buffer.from('{"secret":"sam"}')), headers: {}, bodyPreview: "" }, true);
    expect(text).toBe("Headers and body are visible only to the person who created this endpoint.");
  });

  it("shows an empty body as empty", async () => {
    expect(await show(stored(Buffer.alloc(0)))).toBe("content-type: application/json\n\nThe request had an empty body.");
  });

  it("shows an admin someone else's empty body as empty, with the headers withheld", async () => {
    expect(await show({ ...stored(Buffer.alloc(0)), headers: {} }, true)).toBe(
      "Headers are visible only to the person who created this endpoint.\n\nThe request had an empty body.",
    );
  });
});
