import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@botyard/core";
import { getHideBotActivity } from "../../lib/botActivity.ts";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { initialsOf } from "../../ui/index.ts";
import { MorePage } from "../more/MorePage.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { NotificationChannelsCard } from "./NotificationChannelsCard.tsx";
import { passwordAndSso, passwordOnly } from "./testAuthConfig.ts";

// jsdom has no image decoder or canvas; the page only needs "a prepared image".
vi.mock("./picture.ts", async (original) => ({
  ...(await original<typeof import("./picture.ts")>()),
  preparePicture: vi.fn(async (file: Blob) => new Blob([await file.arrayBuffer()], { type: "image/webp" })),
}));

afterEach(resetFetch);

const picture = { id: "pic_1", contentType: "image/webp" as const, bytes: 3, width: 256, height: 256, updatedAt: 1_700_000_100_000 };
const png = () => new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }), { headers: { "content-type": "image/webp" } });

describe("Account page", () => {
  it("shows a member who they are, what their role allows and how they sign in", async () => {
    const mo: PublicUser = { ...testMember, lastLoginAt: Date.UTC(2026, 10, 20, 9, 30) };
    const api = mockApi({ "GET /api/auth/config": passwordOnly, "GET /api/notifications/channels": () => ({ items: [] }) });
    renderWithProviders(<AccountPage />, undefined, { viewer: mo });
    expect(await screen.findByRole("heading", { name: "Mo Member" })).toBeTruthy();
    expect(screen.getAllByText("mo@example.com").length).toBeGreaterThan(0);
    const role = screen.getByRole("region", { name: "Your role" });
    expect(within(role).getByText("Member.")).toBeTruthy();
    expect(within(role).getByText(/You can use everything in Botyard/)).toBeTruthy();
    expect(within(role).getByText("An admin can change your role.")).toBeTruthy();
    expect(within(role).getByText(/Only admins choose the models bots use/)).toBeTruthy();
    expect(within(role).queryByText(/Add and remove people/)).toBeNull();
    await waitFor(() => expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Password"));
    expect(screen.getByText("Last signed in").nextElementSibling!.textContent).toContain("2026");
    // No picture: initials, and nothing is fetched for one.
    expect(screen.getByText("MM")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a picture" })).toBeTruthy();
    // Only sign-in options and the person's notification channels are read.
    expect(api.calls.map((c) => c.path).sort()).toEqual(["/api/auth/config", "/api/notifications/channels"]);
  });

  it("tells an admin what admins can do, and names single sign-on when that is how they sign in", async () => {
    mockApi({ "GET /api/auth/config": passwordAndSso });
    renderWithProviders(<AccountPage />, undefined, { viewer: { ...testAdmin, hasPassword: false, oidc: { issuer: "https://id.example.com", subject: "abc" } } });
    const role = await screen.findByRole("region", { name: "Your role" });
    expect(within(role).getByText("Admin.")).toBeTruthy();
    expect(within(role).getByText(/Add and remove people/)).toBeTruthy();
    expect(within(role).getByText(/not the text of other people's chats/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Pocket ID"));
    expect(screen.getByText("Last signed in").nextElementSibling!.textContent).toBe("Never");
  });

  it("shows times in 12-hour form by default, and saves and applies a 24-hour preference", async () => {
    const mo: PublicUser = { ...testMember, lastLoginAt: Date.UTC(2026, 10, 20, 9, 30) };
    let sent: unknown;
    const api = mockApi({
      "GET /api/auth/config": passwordOnly,
      "GET /api/notifications/channels": () => ({ items: [] }),
      "PATCH /api/auth/me": (body) => {
        sent = body;
        return { ...mo, preferences: { timeFormat: "24h" } };
      },
    });
    const { client } = renderWithProviders(<AccountPage />, undefined, { viewer: mo });
    const select = (await screen.findByLabelText("Time format")) as HTMLSelectElement;
    expect(select.value).toBe("12h");
    const lastSignIn = () => screen.getByText("Last signed in").nextElementSibling!.textContent;
    expect(lastSignIn()).toMatch(/2026, \d{1,2}:30 [AP]M$/);

    await userEvent.selectOptions(select, "24h");
    await screen.findByText("Time format saved.");
    expect(sent).toEqual({ preferences: { timeFormat: "24h" } });
    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH /api/auth/me"]);
    expect(client.getQueryData(["auth", "me"])).toMatchObject({ preferences: { timeFormat: "24h" } });
    // Applied at once, everywhere times are shown.
    expect(lastSignIn()).toMatch(/2026, \d\d:30$/);
  });

  it("puts the time format back when saving it fails", async () => {
    const mo: PublicUser = { ...testMember, lastLoginAt: Date.UTC(2026, 10, 20, 9, 30) };
    mockApi({
      "GET /api/auth/config": passwordOnly,
      "GET /api/notifications/channels": () => ({ items: [] }),
      "PATCH /api/auth/me": () => apiError(500, "internal", "The server is having trouble."),
    });
    renderWithProviders(<AccountPage />, undefined, { viewer: mo });
    const select = (await screen.findByLabelText("Time format")) as HTMLSelectElement;
    await userEvent.selectOptions(select, "24h");
    await screen.findByText("The server is having trouble.");
    expect(select.value).toBe("12h");
    expect(screen.getByText("Last signed in").nextElementSibling!.textContent).toMatch(/[AP]M$/);
  });

  it("shows a saved 24-hour preference", async () => {
    const mo: PublicUser = { ...testMember, lastLoginAt: Date.UTC(2026, 10, 20, 9, 30), preferences: { timeFormat: "24h" } };
    mockApi({ "GET /api/auth/config": passwordOnly, "GET /api/notifications/channels": () => ({ items: [] }) });
    renderWithProviders(<AccountPage />, undefined, { viewer: mo });
    expect(((await screen.findByLabelText("Time format")) as HTMLSelectElement).value).toBe("24h");
    expect(screen.getByText("Last signed in").nextElementSibling!.textContent).toMatch(/2026, \d\d:30$/);
  });

  it("uploads a prepared picture, shows it, and removes it", async () => {
    let sent: unknown;
    const api = mockApi({
      "PUT /api/auth/me/picture": (_body, _url, init) => {
        sent = init?.body;
        return { ...testMember, picture };
      },
      "GET /api/auth/me/picture": png,
      "DELETE /api/auth/me/picture": () => testMember,
    });
    const { client } = renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    const file = new File([new Uint8Array([9, 9, 9])], "me.png", { type: "image/png" });
    await userEvent.upload(await screen.findByLabelText("Picture file"), file);
    await screen.findByText("Picture saved.");
    expect(sent).toBeInstanceOf(Blob);
    expect((sent as Blob).type).toBe("image/webp");
    expect((api.fetch.mock.calls.find(([, init]) => init?.method === "PUT")![1]!.headers as Record<string, string>)["Content-Type"]).toBe("image/webp");
    // The page shows whoever the session says is signed in; the saved account replaces it.
    expect(client.getQueryData(["auth", "me"])).toMatchObject({ picture });

    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /api/auth/me/picture"]);
  });

  it("shows the picture of someone who has one, and lets them remove it", async () => {
    const api = mockApi({ "GET /api/auth/me/picture": png, "DELETE /api/auth/me/picture": () => testMember });
    const { container } = renderWithProviders(<AccountPage />, undefined, { viewer: { ...testMember, picture } });
    await waitFor(() => expect(container.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/webp;base64,/));
    expect(api.calls[0]).toMatchObject({ method: "GET", path: "/api/auth/me/picture" });
    expect(screen.getByRole("button", { name: "Change picture" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByText("Picture removed.");
    expect(api.writes()).toEqual([{ method: "DELETE", path: "/api/auth/me/picture", body: undefined }]);
  });

  it("says why a picture was refused", async () => {
    mockApi({ "PUT /api/auth/me/picture": () => apiError(400, "not_an_image", "Use a PNG, JPEG or WebP image.") });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    await userEvent.upload(await screen.findByLabelText("Picture file"), new File(["x"], "notes.png", { type: "image/png" }));
    expect(await screen.findByText("Use a PNG, JPEG or WebP image.")).toBeTruthy();
  });

  it("includes This device settings (theme, bot activity toggle, server address) for every user", async () => {
    mockApi({ "GET /api/auth/config": passwordOnly, "GET /api/notifications/channels": () => ({ items: [] }) });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });

    const device = await screen.findByRole("region", { name: "This device" });
    expect(within(device).getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
    expect(within(device).getByRole("button", { name: "Save server address", description: "No changes" })).toHaveProperty("disabled", true);

    const toggle = within(device).getByRole("switch", { name: "Hide bot activity in chats" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(getHideBotActivity()).toBe(true);
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(getHideBotActivity()).toBe(false);
    await userEvent.click(toggle);
    expect(getHideBotActivity()).toBe(true);
  });
});

describe("finding your account", () => {
  it("heads the phone's More page with who is signed in", async () => {
    mockApi({});
    renderWithProviders(<MorePage />, undefined, { viewer: testMember });
    const link = await screen.findByRole("link", { name: "Account: Mo Member" });
    expect(link.getAttribute("href")).toBe("/account");
    expect(within(link).getByText("mo@example.com")).toBeTruthy();
    expect(within(link).getByText("Member")).toBeTruthy();
  });

  it("makes initials from the first and last word of a name", () => {
    expect(initialsOf("Ada Admin")).toBe("AA");
    expect(initialsOf("  mo  ")).toBe("M");
    expect(initialsOf("Jean Luc van Damme")).toBe("JD");
    expect(initialsOf("")).toBe("?");
  });

  it("shows a pending approvals pill on the More page Approvals row", async () => {
    mockApi({
      "GET /api/approvals": () => ({
        items: [
          {
            conversationId: "conv_1",
            conversationKind: "run",
            conversationTitle: "Nightly",
            messageId: "m1",
            botId: "b1",
            botName: "Atlas",
            kind: "tool_approval",
            generation: 1,
            requestedAt: 1000,
            calls: [],
          },
          {
            conversationId: "conv_2",
            conversationKind: "direct",
            conversationTitle: "Chat",
            messageId: "m2",
            botId: "b1",
            botName: "Atlas",
            kind: "tool_approval",
            generation: 1,
            requestedAt: 2000,
            calls: [],
          },
        ],
      }),
    });
    renderWithProviders(<MorePage />, undefined, { viewer: testMember });
    const approvalsLink = await screen.findByRole("link", { name: "Approvals, 2 pending" });
    expect(approvalsLink.getAttribute("href")).toBe("/approvals");
    expect(within(approvalsLink).getByText("2")).toBeTruthy();
  });
});

describe("NotificationChannelsCard", () => {
  it("shows an error banner with Retry instead of masking fetch errors as empty", async () => {
    let fail = true;
    mockApi({
      "GET /api/notifications/channels": () =>
        fail
          ? apiError(500, "internal", "Database offline.")
          : {
              items: [
                {
                  id: "ch_1",
                  userId: testMember.id,
                  name: "Ops Slack",
                  kind: "webhook",
                  webhookFormat: "slack",
                  urlHost: "hooks.slack.com",
                  graceDelaySeconds: 20,
                  enabled: true,
                  hasUrl: true,
                  hasSecret: false,
                  hasSubscription: false,
                  createdAt: 1000,
                  updatedAt: 1000,
                },
              ],
            },
      "POST /api/notifications/channels/ch_1/test": () => ({ ok: true, message: "Delivered to Slack." }),
    });
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });

    expect((await screen.findByRole("alert")).textContent).toContain("Database offline.");
    expect(screen.queryByText("No notification channels configured yet.")).toBeNull();

    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Ops Slack")).toBeTruthy();
    expect(screen.getByText("20s delay")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Ops Slack" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Test Ops Slack" }));
    const row = screen.getByRole("listitem");
    expect((await within(row).findByRole("status")).textContent).toContain("Delivered to Slack.");
  });

  it("validates HTTPS URL inline, adjusts grace delay and secret visibility by type/format, and submits", async () => {
    const api = mockApi({
      "GET /api/notifications/channels": () => ({ items: [] }),
      "POST /api/notifications/channels": (body) => ({
        id: "ch_new",
        userId: testMember.id,
        ...(body as Record<string, unknown>),
        hasUrl: true,
        hasSecret: false,
        hasSubscription: false,
        createdAt: 1000,
        updatedAt: 1000,
      }),
    });
    const user = userEvent.setup();
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("No notification channels configured yet.");

    await user.click(screen.getByRole("button", { name: "Add channel" }));
    const delayInput = screen.getByLabelText("Grace delay (seconds)") as HTMLInputElement;
    expect(delayInput.value).toBe("15");

    // Switching to email updates default grace delay to 60s; switching back restores 15s.
    await user.selectOptions(screen.getByLabelText("Channel type"), "email");
    expect(delayInput.value).toBe("60");
    await user.selectOptions(screen.getByLabelText("Channel type"), "webhook");
    expect(delayInput.value).toBe("15");

    // Secret field is shown for generic and ntfy, hidden for slack/discord.
    expect(screen.getByLabelText("Signing secret or token (optional)")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Format"), "slack");
    expect(screen.queryByLabelText("Signing secret or token (optional)")).toBeNull();
    expect((screen.getByLabelText("HTTPS URL") as HTMLInputElement).placeholder).toContain("hooks.slack.com");

    // Rejects non-HTTPS URL inline without calling the API.
    await user.type(screen.getByLabelText("HTTPS URL"), "http://hooks.slack.com/services/1");
    await user.click(screen.getByRole("button", { name: "Save channel" }));
    expect(await screen.findByText(/must start with https:\/\//i)).toBeTruthy();
    expect(api.writes()).toHaveLength(0);

    // Submitting a valid HTTPS URL and custom grace delay sends the expected payload.
    await user.clear(screen.getByLabelText("HTTPS URL"));
    await user.type(screen.getByLabelText("HTTPS URL"), "https://hooks.slack.com/services/T/B/X");
    await user.clear(delayInput);
    await user.type(delayInput, "45");
    await user.click(screen.getByRole("button", { name: "Save channel" }));

    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]).toEqual({
      method: "POST",
      path: "/api/notifications/channels",
      body: {
        name: "slack webhook",
        kind: "webhook",
        webhookFormat: "slack",
        url: "https://hooks.slack.com/services/T/B/X",
        graceDelaySeconds: 45,
        enabled: true,
      },
    });
  });
});
