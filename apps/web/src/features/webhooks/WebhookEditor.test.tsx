import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicWebhookEndpoint } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { WebhookEditor } from "./WebhookEditor.tsx";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const endpoint: PublicWebhookEndpoint = {
  id: "hook_1", name: "GitHub releases", url: "http://localhost:8802/hooks/hook_1", hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0,
  signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target: { type: "routine", routineId: "rtn_1" },
};
const base = {
  "GET /api/bots": { items: [{ id: "b_atlas", name: "Atlas" }] },
  "GET /api/routines": { items: [{ id: "rtn_1", name: "Draft release notes", botId: "b_atlas" }] },
  "GET /api/webhooks/hook_1/deliveries": { items: [] },
};

describe("WebhookEditor", () => {
  it("keeps a new draft on navigation and lets the author discard it", async () => {
    fakeApi(base);
    const { router } = renderWithProviders(<WebhookEditor />);
    await userEvent.type(await screen.findByLabelText("Name"), "Daily digest");
    void router.navigate({ to: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByDisplayValue("Daily digest")).toBeTruthy();
    void router.navigate({ to: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
  });

  it("creates an endpoint with the chosen scheme, key source and target", async () => {
    const api = fakeApi({ ...base, "POST /api/webhooks": (r: { body: object }) => ({ ...endpoint, ...r.body, id: "hook_new", secret: "whsec_once" }) });
    const user = userEvent.setup();
    const { router } = renderWithProviders(<WebhookEditor />);
    await user.type(await screen.findByLabelText("Name"), "Disputes");
    await user.click(screen.getByRole("radio", { name: "Stripe" }));
    // Stripe events carry their id in the body, so the key source follows.
    expect((screen.getByRole("radio", { name: "JSON path" }) as HTMLInputElement).checked).toBe(true);
    await user.selectOptions(await screen.findByLabelText("Routine"), "rtn_1");
    await user.clear(screen.getByLabelText("Attempts"));
    await user.type(screen.getByLabelText("Attempts"), "3");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(api.calls.some((c) => c.method === "POST")).toBe(true));
    await waitFor(() => expect(router.state.location.pathname).toBe("/webhooks/hook_new"));
    expect(api.calls.find((c) => c.method === "POST")!.body).toEqual({
      name: "Disputes",
      target: { type: "routine", routineId: "rtn_1" },
      signature: { scheme: "stripe", toleranceSeconds: 300 },
      idempotency: { source: "json-path", jsonPath: "id", ttlSeconds: 86_400 },
      maxAttempts: 3,
      enabled: true,
    });
  });

  it.each([
    [true, "Rotate the signing secret to sign a test delivery."],
    [false, "Enable the endpoint to send a test delivery."],
  ] as const)("explains why a test delivery is disabled (enabled=%s)", async (enabled, reason) => {
    fakeApi(base);
    renderWithProviders(<WebhookEditor endpoint={{ ...endpoint, enabled }} />);
    const button = await screen.findByRole("button", { name: "Send test delivery", description: reason });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(within(button.parentElement!).getByText(reason)).toBeTruthy();
  });

  it("shows a rotated secret once, with a curl signed by it", async () => {
    fakeApi({ ...base, "POST /api/webhooks/hook_1/rotate-secret": { secret: "whsec_new_secret" }, "GET /api/webhooks/hook_1": endpoint });
    const user = userEvent.setup();
    renderWithProviders(<WebhookEditor endpoint={endpoint} />);
    expect((await screen.findByLabelText("Endpoint URL") as HTMLInputElement).value).toBe(endpoint.url);
    const curl = () => screen.getByLabelText("Example curl command").textContent!;
    await waitFor(() => expect(curl()).toContain("<secret>"));
    await user.click(screen.getByRole("button", { name: "Rotate secret" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Rotate" }));
    const once = await screen.findByRole("region", { name: "New signing secret" });
    expect((within(once).getByLabelText("Signing secret") as HTMLInputElement).value).toBe("whsec_new_secret");
    expect(within(once).getByText("It will not be shown again. If you lose it, rotate it to get a new one.")).toBeTruthy();
    const body = JSON.stringify({ action: "published", release: { tag_name: "v1.0.0", name: "First release" } });
    const sig = createHmac("sha256", "whsec_new_secret").update(body).digest("hex");
    await waitFor(() => expect(curl()).toContain(`X-Hub-Signature-256: sha256=${sig}`));
    await user.click(within(once).getByRole("button", { name: "I've saved it" }));
    expect(screen.queryByRole("region", { name: "New signing secret" })).toBeNull();
    await waitFor(() => expect(curl()).toContain("<secret>"));
  });
});
