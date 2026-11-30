import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicWebhookEndpoint } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, fakeApi } from "../computers/testApi.ts";
import { draftFrom, forgetSecret, peekSecret, peekSecretNotShown, stashSecret, stashSecretNotShown, validateEndpoint } from "./model.ts";
import { resetSecretStatesForTests } from "./secretState.ts";
import { WebhookEditor } from "./WebhookEditor.tsx";

afterEach(() => {
  setFetch((...a) => globalThis.fetch(...a));
  forgetSecret("hook_1");
  resetSecretStatesForTests();
});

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

  it("defaults bot results to chat and saves an explicit opt-out", async () => {
    const hook = { ...endpoint, target: { type: "bot" as const, botId: "b_atlas", promptTemplate: "{{payload}}" } };
    const api = fakeApi({ ...base, "PATCH /api/webhooks/hook_1": { ...hook, postToChat: false } });
    renderWithProviders(<WebhookEditor endpoint={hook} />);
    const toggle = await screen.findByRole("switch", { name: /Post results to the creator/ });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(toggle);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.calls.find(c => c.method === "PATCH")?.body).toMatchObject({ postToChat: false }));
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
      approvalMode: "pause",
      approvalProfile: "bot_default",
      approvalTtlSeconds: 86_400,
      approvalTimeoutAction: "fail",
      idempotencyKey: expect.stringMatching(/^hook-create-[0-9a-f]{32}$/),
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

  it.each(["secret first", "not-shown first"] as const)(
    "when two creates hand over both a secret and a not-shown mark (%s), the secret wins and no rotate prompt follows it",
    async (order) => {
      if (order === "secret first") {
        stashSecret("hook_1", "whsec_handed_over");
        stashSecretNotShown("hook_1");
      } else {
        stashSecretNotShown("hook_1");
        stashSecret("hook_1", "whsec_handed_over");
      }
      expect([peekSecret("hook_1"), peekSecretNotShown("hook_1")]).toEqual(["whsec_handed_over", false]);
      fakeApi({ ...base, "GET /api/webhooks/hook_1": endpoint });
      const user = userEvent.setup();
      renderWithProviders(<WebhookEditor endpoint={endpoint} />);
      const once = await screen.findByRole("region", { name: "New signing secret" });
      expect((within(once).getByLabelText("Signing secret") as HTMLInputElement).value).toBe("whsec_handed_over");
      await user.click(within(once).getByRole("button", { name: "I've saved it" }));
      expect(screen.queryByRole("region", { name: "New signing secret" })).toBeNull();
      expect(screen.queryByRole("region", { name: "Signing secret not shown" })).toBeNull();
    },
  );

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

  describe("when rotating fails", () => {
    // Synthetic secrets only; the "prior" one is what the page showed before the rotate.
    const PRIOR = "whsec_prior_synthetic";
    const NEXT = "whsec_next_synthetic";
    const githubSig = (secret: string) =>
      createHmac("sha256", secret).update(JSON.stringify({ action: "published", release: { tag_name: "v1.0.0", name: "First release" } })).digest("hex");
    const curl = () => screen.getByLabelText("Example curl command").textContent!;
    const testButton = () => screen.getByRole("button", { name: "Send test delivery" }) as HTMLButtonElement;

    async function openWithPriorSecret(rotate: () => unknown) {
      stashSecret("hook_1", PRIOR);
      const api = fakeApi({ ...base, "GET /api/webhooks/hook_1": endpoint, "POST /api/webhooks/hook_1/rotate-secret": rotate });
      const user = userEvent.setup();
      renderWithProviders(<WebhookEditor endpoint={endpoint} />);
      await screen.findByRole("region", { name: "New signing secret" });
      await waitFor(() => expect(curl()).toContain(githubSig(PRIOR)));
      expect(testButton().disabled).toBe(false);
      await user.click(screen.getByRole("button", { name: "Rotate secret" }));
      await user.click(within(screen.getByRole("dialog", { name: "Rotate the signing secret?" })).getByRole("button", { name: "Rotate" }));
      return { api, user };
    }

    it("keeps the current secret usable when the server refused the rotation", async () => {
      await openWithPriorSecret(() => apiError(403, "forbidden", "Only an admin can do this."));
      const dialog = screen.getByRole("dialog", { name: "Rotate the signing secret?" });
      expect((await within(dialog).findByRole("alert")).textContent).toBe("Only an admin can do this. The secret was not changed, so the current one keeps working.");
      expect(within(dialog).getByRole("button", { name: "Rotate" })).toBeTruthy();
      const once = screen.getByRole("region", { name: "New signing secret" });
      expect((within(once).getByLabelText("Signing secret") as HTMLInputElement).value).toBe(PRIOR);
      expect(screen.queryByRole("region", { name: "Signing secret needs rotating" })).toBeNull();
      expect(curl()).toContain(githubSig(PRIOR));
      expect(testButton().disabled).toBe(false);
    });

    it.each([
      ["the connection drops", () => { throw new TypeError("synthetic network failure"); }],
      ["a gateway times out", () => apiError(504, "unavailable", "Gateway timeout")],
      ["the request times out", () => apiError(408, "timeout", "Request timeout")],
      ["another write conflicts", () => apiError(409, "conflict", "The endpoint changed meanwhile.")],
      ["the success answer has no secret", () => ({})],
      ["the success answer can't be read", () => new Response("not json", { status: 200 })],
    ])("stops offering the old secret when %s, and recovers by rotating again", async (_, failure) => {
      let calls = 0;
      const { user } = await openWithPriorSecret(() => (++calls === 1 ? failure() : { secret: NEXT }));
      const dialog = screen.getByRole("dialog", { name: "Rotate the signing secret?" });
      expect((await within(dialog).findByRole("alert")).textContent).toContain("treat the old secret as no longer working. Rotate again");
      // Nothing on the page may present the earlier secret, or a command signed with it, as current.
      expect(screen.queryByRole("region", { name: "New signing secret" })).toBeNull();
      expect(screen.queryByDisplayValue(PRIOR)).toBeNull();
      await waitFor(() => expect(curl()).toContain("<secret>"));
      expect(curl()).not.toContain(githubSig(PRIOR));
      expect(testButton().disabled).toBe(true);
      expect(testButton().getAttribute("aria-describedby")).toBe("test-delivery-hint");
      const notice = screen.getByRole("region", { name: "Signing secret needs rotating" });
      expect(within(notice).getByText("The secret may have changed")).toBeTruthy();

      await user.click(within(dialog).getByRole("button", { name: "Rotate again" }));
      const once = await screen.findByRole("region", { name: "New signing secret" });
      expect((within(once).getByLabelText("Signing secret") as HTMLInputElement).value).toBe(NEXT);
      expect(screen.queryByRole("region", { name: "Signing secret needs rotating" })).toBeNull();
      await waitFor(() => expect(curl()).toContain(githubSig(NEXT)));
      expect(testButton().disabled).toBe(false);
      expect(calls).toBe(2);
    });

    it("withholds the old secret while the rotation is in flight and guards leaving the page", async () => {
      let answer: ((r: Response) => void) | undefined;
      stashSecret("hook_1", PRIOR);
      const api = fakeApi({ ...base, "GET /api/webhooks/hook_1": endpoint });
      setFetch(((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith("/rotate-secret") ? new Promise<Response>((resolve) => (answer = resolve)) : api.fetch(input, init)) as typeof fetch);
      const user = userEvent.setup();
      const { router } = renderWithProviders(<WebhookEditor endpoint={endpoint} />);
      await waitFor(() => expect(curl()).toContain(githubSig(PRIOR)));
      await user.click(screen.getByRole("button", { name: "Rotate secret" }));
      await user.click(within(screen.getByRole("dialog", { name: "Rotate the signing secret?" })).getByRole("button", { name: "Rotate" }));
      await waitFor(() => expect(testButton().disabled).toBe(true));
      expect(screen.getByText("Wait for the secret rotation to finish.")).toBeTruthy();
      expect(screen.queryByDisplayValue(PRIOR)).toBeNull();
      await waitFor(() => expect(curl()).not.toContain(githubSig(PRIOR)));

      void router.navigate({ to: "/chats" });
      expect(await screen.findByText(/The secret is still being rotated/)).toBeTruthy();
      // The dialog's text renders before its effect opens it, and its buttons are accessible only once open.
      await user.click(await screen.findByRole("button", { name: "Keep editing" }));
      expect(router.state.location.pathname).toBe("/");

      await waitFor(() => expect(answer).toBeDefined());
      answer!(Response.json({ secret: NEXT }));
      await waitFor(() => expect(curl()).toContain(githubSig(NEXT)));
      expect(testButton().disabled).toBe(false);
    });

    it("keeps unsaved edits through a rotation", async () => {
      const { user } = await openWithPriorSecret(() => ({ secret: NEXT }));
      await screen.findByDisplayValue(NEXT);
      await user.clear(screen.getByLabelText("Name"));
      await user.type(screen.getByLabelText("Name"), "Renamed");
      await user.click(screen.getByRole("button", { name: "Rotate secret" }));
      await user.click(within(screen.getByRole("dialog", { name: "Rotate the signing secret?" })).getByRole("button", { name: "Rotate" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rotate the signing secret?" })).toBeNull());
      expect(screen.getByDisplayValue("Renamed")).toBeTruthy();
      expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("stops offering a secret once a test signed with it is rejected", async () => {
    stashSecret("hook_1", "whsec_stale_synthetic");
    const api = fakeApi({ ...base, "POST /hooks/hook_1": apiError(401, "invalid_signature", "The webhook signature is missing or invalid.") });
    const user = userEvent.setup();
    renderWithProviders(<WebhookEditor endpoint={endpoint} />);
    await screen.findByDisplayValue("whsec_stale_synthetic");
    await user.click(screen.getByRole("button", { name: "Send test delivery" }));
    const notice = await screen.findByRole("region", { name: "Signing secret needs rotating" });
    expect(within(notice).getByText("The secret shown here is no longer current")).toBeTruthy();
    expect(screen.queryByDisplayValue("whsec_stale_synthetic")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("Example curl command").textContent).toContain("<secret>"));
    expect((screen.getByRole("button", { name: "Send test delivery" }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.calls.filter((c) => c.path === "/hooks/hook_1")).toHaveLength(1);
    await user.click(within(notice).getByRole("button", { name: "Rotate again" }));
    expect(screen.getByRole("dialog", { name: "Rotate the signing secret?" })).toBeTruthy();
  });

  it("gates approvalTtlSeconds validation to bot-targeted endpoints in pause mode", () => {
    const routineTarget = { ...draftFrom(endpoint), approvalTtlSeconds: 10 };
    expect(validateEndpoint(routineTarget, false).approvalTtlSeconds).toBeUndefined();

    const botDeny = { ...draftFrom(endpoint), targetType: "bot" as const, botId: "b_atlas", promptTemplate: "Hi", approvalMode: "deny" as const, approvalTtlSeconds: 10 };
    expect(validateEndpoint(botDeny, false).approvalTtlSeconds).toBeUndefined();

    const botPause = { ...botDeny, approvalMode: "pause" as const };
    expect(validateEndpoint(botPause, false).approvalTtlSeconds).toMatch(/5 minutes to 7 days/);
  });
});
