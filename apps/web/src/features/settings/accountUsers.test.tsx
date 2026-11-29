import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import type { PublicUser } from "@botyard/core";
import { setApiBaseUrl } from "../../lib/connection.ts";
import { endSession, onSignedOut } from "../../lib/session.ts";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { AccountPage } from "../account/AccountPage.tsx";
import { passwordAndSso, passwordOnly, ssoOnly } from "../account/testAuthConfig.ts";
import { SettingsPage } from "./SettingsPage.tsx";
import { UsersSection } from "./UsersSection.tsx";

afterEach(resetFetch);

const sam: PublicUser = { ...testMember, id: "u_sam", name: "Sam Reyes", email: "sam@example.com", hasPassword: false };
/** Sam after their first single sign-on: linked to the identity provider, still no password. */
const samLinked: PublicUser = { ...sam, oidc: { issuer: "https://id.example.com", subject: "sam-sub" }, lastLoginAt: 1_700_000_200_000 };


describe("Settings by role", () => {
  it("shows a member only their account and this device, and requests nothing admin-only", async () => {
    const api = mockApi({});
    renderWithProviders(<SettingsPage />, undefined, { viewer: testMember });
    expect(await screen.findByRole("heading", { name: "Account" })).toBeTruthy();
    const nav = screen.getByRole("complementary", { name: "Settings sections" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Account", "This device"]);
    expect(screen.queryByRole("link", { name: "Models → Providers" })).toBeNull();
    expect(screen.queryByText("Users")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(api.calls.map((c) => c.path)).toEqual([]);
  });

  it("shows an admin storage, server, users, account and this device", async () => {
    mockApi({ "GET /api/providers": () => ({ items: [] }), "GET /api/users": () => ({ items: [testAdmin] }) });
    renderWithProviders(<SettingsPage />);
    const nav = await screen.findByRole("complementary", { name: "Settings sections" });
    expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Storage", "Server", "Users", "Account", "This device"]);
    expect(await screen.findByRole("list", { name: "People" })).toBeTruthy();
  });

  it("no longer offers an API token field on this device", async () => {
    mockApi({});
    renderWithProviders(<SettingsPage />, undefined, { viewer: testMember });
    await screen.findByLabelText("Server address");
    expect(screen.queryByLabelText(/token/i)).toBeNull();
  });
});

describe("Account", () => {
  it("renames, changes the password and signs out", async () => {
    const api = mockApi({
      "GET /api/auth/config": passwordOnly,
      "GET /api/notifications/channels": () => ({ items: [] }),
      "PATCH /api/auth/me": (body) => ({ ...testMember, ...(body as object) }),
      "POST /api/auth/logout": () => ({ ok: true }),
    });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    const name = await screen.findByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Mo L.");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    await screen.findByText("Name saved.");

    await userEvent.type(screen.getByLabelText("Current password"), "old password!");
    await userEvent.type(screen.getByLabelText("New password"), "brand new password");
    await userEvent.type(screen.getByLabelText("Repeat new password"), "brand new passwordX");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(screen.getByRole("alert").textContent).toBe("The new passwords don't match.");
    await userEvent.clear(screen.getByLabelText("Repeat new password"));
    await userEvent.type(screen.getByLabelText("Repeat new password"), "brand new password");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    await screen.findByText("Password changed. Your other sessions were signed out.");
    expect((screen.getByLabelText("New password") as HTMLInputElement).value).toBe("");

    const reasons: string[] = [];
    const off = onSignedOut((r) => reasons.push(r));
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(reasons).toEqual(["signed-out"]));
    off();
    expect(api.writes()).toEqual([
      { method: "PATCH", path: "/api/auth/me", body: { name: "Mo L." } },
      { method: "PATCH", path: "/api/auth/me", body: { currentPassword: "old password!", newPassword: "brand new password" } },
      { method: "POST", path: "/api/auth/logout", body: {} },
    ]);
  });

  it("signs out everywhere, and reads a signed-out notice that races the response as signing out", async () => {
    let release!: () => void;
    const api = mockApi({
      "POST /api/auth/logout-all": () => new Promise<Response>((r) => (release = () => r(Response.json({ ok: true })))),
    });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    const reasons: string[] = [];
    const off = onSignedOut((r) => reasons.push(r));
    await userEvent.click(await screen.findByRole("button", { name: "Sign out everywhere" }));
    // The event stream hears the session end before the response arrives.
    endSession("expired");
    release();
    // The late response finds that session already ended and does not end whatever came after it.
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign out everywhere" }).hasAttribute("disabled")).toBe(false));
    expect(reasons).toEqual(["signed-out"]);
    expect(screen.queryByText(/Couldn't sign out/)).toBeNull();
    off();
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/auth/logout-all", body: {} }]);
  });

  it("shows the server's reason when the current password is wrong", async () => {
    mockApi({
      "GET /api/auth/config": passwordOnly,
      "GET /api/notifications/channels": () => ({ items: [] }),
      "PATCH /api/auth/me": () => apiError(400, "wrong_password", "Your current password isn't right."),
    });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    await userEvent.type(await screen.findByLabelText("Current password"), "nope");
    await userEvent.type(screen.getByLabelText("New password"), "brand new password");
    await userEvent.type(screen.getByLabelText("Repeat new password"), "brand new password");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Your current password isn't right.");
  });

  it("never offers a single sign-on account a password form the server would refuse, and says who can set one", async () => {
    // The server answers PATCH /api/auth/me { newPassword } for an account without a password with
    // 400 no_password; the page must not lead anyone there.
    const api = mockApi({ "GET /api/auth/config": passwordAndSso });
    renderWithProviders(<AccountPage />, undefined, { viewer: samLinked });
    expect(await screen.findByText("You sign in with Pocket ID. Your account has no password.")).toBeTruthy();
    expect(screen.getByText("To also sign in with a password, ask an admin to set a password for you. You can change it here afterwards.")).toBeTruthy();
    expect(screen.queryByLabelText("New password")).toBeNull();
    expect(screen.queryByRole("button", { name: /password/i })).toBeNull();
    expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Pocket ID");
    expect(api.writes()).toEqual([]);
  });

  it("points a single sign-on admin to the Users settings, where they can set their own password", async () => {
    mockApi({ "GET /api/auth/config": passwordAndSso });
    renderWithProviders(<AccountPage />, undefined, { viewer: { ...testAdmin, hasPassword: false, oidc: samLinked.oidc } });
    expect(await screen.findByText(/set a password for yourself in Settings, under Users/)).toBeTruthy();
    expect(screen.queryByLabelText("New password")).toBeNull();
  });

  it("tells a single sign-on account there is nothing to set up when the server refuses passwords", async () => {
    mockApi({ "GET /api/auth/config": ssoOnly });
    renderWithProviders(<AccountPage />, undefined, { viewer: samLinked });
    expect(await screen.findByText(/doesn't allow signing in with a password/)).toBeTruthy();
    expect(screen.queryByText(/ask an admin/i)).toBeNull();
  });

  it("shows no password form until the server's sign-in options load, and recovers after an error", async () => {
    let fail = true;
    mockApi({
      "GET /api/auth/config": () => (fail ? apiError(503, "unavailable", "The server is starting. Try again in a moment.") : passwordAndSso()),
      "GET /api/notifications/channels": () => ({ items: [] }),
    });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    expect(await screen.findByText("Checking how people sign in on this server…")).toBeTruthy();
    expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Checking…");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't check how people sign in on this server: The server is starting. Try again in a moment.");
    expect(screen.queryByLabelText("Current password")).toBeNull();
    // What the account itself has, while the server's options are unknown.
    expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Password");
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Current password")).toBeTruthy();
    expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Password");
  });

  it("keeps the change-password form for a password account, noting when only single sign-on signs in", async () => {
    mockApi({ "GET /api/auth/config": ssoOnly });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    expect(await screen.findByText("This server only allows signing in with Pocket ID right now, so your password isn't used to sign in.")).toBeTruthy();
    expect(screen.getByLabelText("Current password")).toBeTruthy();
    // Not linked yet: single sign-on finds the account by its email. Never "Password" while that is refused.
    expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Pocket ID, with this email address");
    expect(screen.getByRole("button", { name: "Change password" })).toBeTruthy();
  });

  it("lists only the ways the server still allows for a linked password account", async () => {
    mockApi({ "GET /api/auth/config": ssoOnly });
    renderWithProviders(<AccountPage />, undefined, { viewer: { ...testMember, oidc: samLinked.oidc } });
    await waitFor(() => expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Pocket ID"));
  });

  it("lists only what the sign-in page offers when the API is on another origin than the page", async () => {
    // Bearer mode: the sign-in page hides single sign-on here, so the account page must not claim it.
    setApiBaseUrl("https://api.example.com");
    try {
      mockApi({ "GET /api/auth/config": passwordAndSso });
      renderWithProviders(<AccountPage />, undefined, { viewer: { ...testMember, oidc: samLinked.oidc } });
      expect(await screen.findByLabelText("Current password")).toBeTruthy();
      expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Password");
      expect(screen.queryByText(/Pocket ID/)).toBeNull();
    } finally {
      setApiBaseUrl(null);
    }
  });

  it("tells a passwordless account on another origin where single sign-on works, and how to sign in here", async () => {
    setApiBaseUrl("https://api.example.com");
    try {
      const api = mockApi({ "GET /api/auth/config": passwordAndSso });
      renderWithProviders(<AccountPage />, undefined, { viewer: samLinked });
      expect(await screen.findByText(/You sign in with Pocket ID, which only works when Botyard is opened from the server's own address/)).toBeTruthy();
      expect(screen.getByText("To sign in from this address, ask an admin to set a password for you. You can change it here afterwards.")).toBeTruthy();
      expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Pocket ID, from the server's own address or the desktop and mobile apps");
      expect(screen.queryByLabelText("New password")).toBeNull();
      expect(api.writes()).toEqual([]);
    } finally {
      setApiBaseUrl(null);
    }
  });

  it("keeps single sign-on for the desktop app talking to a server on another address", async () => {
    const shell = globalThis as { botyardDesktop?: unknown };
    shell.botyardDesktop = { openExternal: vi.fn() };
    setApiBaseUrl("https://api.example.com");
    try {
      mockApi({ "GET /api/auth/config": passwordAndSso });
      renderWithProviders(<AccountPage />, undefined, { viewer: { ...testMember, oidc: samLinked.oidc } });
      await waitFor(() => expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Password and Pocket ID"));
    } finally {
      setApiBaseUrl(null);
      delete shell.botyardDesktop;
    }
  });

  it("warns a signed-in passwordless account after single sign-on was turned off, without contradicting itself", async () => {
    mockApi({ "GET /api/auth/config": passwordOnly });
    renderWithProviders(<AccountPage />, undefined, { viewer: samLinked });
    expect(await screen.findByText("Your account has no password, and this server no longer offers single sign-on, so you can't sign in again once this session ends.")).toBeTruthy();
    expect(screen.getByText("Before you sign out, ask an admin to set a password for you. You can change it here afterwards.")).toBeTruthy();
    expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Nothing, once this session ends");
    expect(screen.queryByText(/You sign in with/)).toBeNull();
    expect(screen.queryByLabelText("New password")).toBeNull();
  });

  it("sends a passwordless admin to set their own password after single sign-on was turned off", async () => {
    mockApi({ "GET /api/auth/config": passwordOnly });
    renderWithProviders(<AccountPage />, undefined, { viewer: { ...testAdmin, hasPassword: false, oidc: samLinked.oidc } });
    expect(await screen.findByText("Before you sign out, set a password for yourself in Settings, under Users. You can change it here afterwards.")).toBeTruthy();
  });

  it("does not send people to an admin to change their email, which no one can change", async () => {
    mockApi({ "GET /api/auth/config": passwordAndSso });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    const email = await screen.findByLabelText("Email");
    expect((email as HTMLInputElement).readOnly).toBe(true);
    expect(document.getElementById(email.getAttribute("aria-describedby")!)!.textContent).toBe("The address you sign in with. It can't be changed.");
    expect(screen.queryByText(/ask an admin to change/i)).toBeNull();
  });
});

describe("Users", () => {
  const people = () => ({ items: [testAdmin, testMember, { ...sam, disabled: true }] });

  it("lists people with role and status, marking you", async () => {
    const api = mockApi({ "GET /api/users": () => ({ items: people().items.map((user) => ({ ...user, picture: { id: "pic" } })) }) });
    renderWithProviders(<UsersSection />);
    const list = await screen.findByRole("list", { name: "People" });
    expect(api.calls.map((call) => call.path).sort()).toEqual(["/api/auth/config", "/api/users"]);
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/Ada Admin\(you\).*Admin/),
      expect.stringMatching(/Mo Member.*Member/),
      expect.stringMatching(/Sam Reyes.*Disabled.*Member/),
    ]);
  });

  it("adds a person with a role and an optional password when single sign-on is set up", async () => {
    const api = mockApi({ "GET /api/auth/config": passwordAndSso, "GET /api/users": people, "POST /api/users": (b) => ({ ...testMember, ...(b as object), id: "u_new", hasPassword: true }) });
    renderWithProviders(<UsersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add person" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/Leave the password empty if they will only use Pocket ID/)).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.com");
    await userEvent.type(within(dialog).getByLabelText("Name"), "New Person");
    await userEvent.selectOptions(within(dialog).getByLabelText("Role"), "admin");
    await userEvent.type(within(dialog).getByLabelText("Password (optional)"), "short");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add person" }));
    expect(within(dialog).getByRole("alert").textContent).toMatch(/at least 10 characters/);
    await userEvent.clear(within(dialog).getByLabelText("Password (optional)"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add person" }));
    await screen.findByText("New Person added.");
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/users", body: { email: "new@example.com", name: "New Person", role: "admin" } }]);
  });

  it("requires a password for a new person when the server has no single sign-on", async () => {
    const api = mockApi({ "GET /api/auth/config": passwordOnly, "GET /api/users": people, "POST /api/users": (b) => ({ ...testMember, ...(b as object), id: "u_new", hasPassword: true }) });
    renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    await userEvent.click(screen.getByRole("button", { name: "Add person" }));
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(within(dialog).getByLabelText("Password")).toBeTruthy());
    expect(within(dialog).queryByText(/single sign-on\./)).toBeNull();
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.com");
    await userEvent.type(within(dialog).getByLabelText("Name"), "New Person");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add person" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Enter a password of at least 10 characters. This server has no single sign-on, so it's the only way they can sign in.");
    expect(api.writes()).toEqual([]);
    await userEvent.type(within(dialog).getByLabelText("Password"), "a fresh password");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add person" }));
    await screen.findByText("New Person added.");
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/users", body: { email: "new@example.com", name: "New Person", role: "member", password: "a fresh password" } }]);
  });

  it("asks for no password when the server only allows single sign-on", async () => {
    const api = mockApi({ "GET /api/auth/config": ssoOnly, "GET /api/users": people, "POST /api/users": (b) => ({ ...sam, ...(b as object), id: "u_new" }) });
    renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    await userEvent.click(screen.getByRole("button", { name: "Add person" }));
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText(/They sign in with Pocket ID, using this email address/)).toBeTruthy());
    expect(within(dialog).queryByLabelText(/Password/)).toBeNull();
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.com");
    await userEvent.type(within(dialog).getByLabelText("Name"), "New Person");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add person" }));
    await screen.findByText("New Person added.");
    expect(api.writes()[0]!.body).toEqual({ email: "new@example.com", name: "New Person", role: "member" });
  });

  it("flags a passwordless account that cannot sign in without single sign-on, and lets the admin set a password", async () => {
    const api = mockApi({ "GET /api/auth/config": passwordOnly, "GET /api/users": () => ({ items: [testAdmin, sam] }), "PATCH /api/users/:id": () => ({ ...sam, hasPassword: true }) });
    renderWithProviders(<UsersSection />);
    const list = await screen.findByRole("list", { name: "People" });
    const row = await within(list).findByText("Can't sign in");
    expect(row.closest("li")!.textContent).toMatch(/Sam Reyes.*Set a password so they can sign in/);
    expect(within(list).getAllByText("Can't sign in")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Actions for Sam Reyes" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Set password" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("New password"), "a fresh password");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save password" }));
    await screen.findByText("Password for Sam Reyes changed.");
    expect(api.writes()).toEqual([{ method: "PATCH", path: "/api/users/u_sam", body: { password: "a fresh password" } }]);
  });

  it("does not flag a passwordless account while single sign-on can link it", async () => {
    mockApi({ "GET /api/auth/config": passwordAndSso, "GET /api/users": () => ({ items: [testAdmin, sam, samLinked] }) });
    renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Can't sign in")).toBeNull();
  });

  it("offers no password actions when the server only allows single sign-on", async () => {
    mockApi({ "GET /api/auth/config": ssoOnly, "GET /api/users": () => ({ items: [testAdmin, testMember, samLinked] }) });
    renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    await waitFor(async () => {
      await userEvent.click(screen.getByRole("button", { name: "Actions for Mo Member" }));
      expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Make admin", "Disable", "Remove"]);
    });
  });

  it("submits nothing until the server's sign-in options arrive, then requires a password on a password-only server", async () => {
    let release!: () => void;
    const api = mockApi({
      "GET /api/auth/config": () => new Promise<Response>((r) => (release = () => r(Response.json(passwordOnly())))),
      "GET /api/users": people,
      "POST /api/users": (b) => ({ ...testMember, ...(b as object), id: "u_new", hasPassword: true }),
    });
    renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    await userEvent.click(screen.getByRole("button", { name: "Add person" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Checking how people sign in on this server…")).toBeTruthy();
    expect(within(dialog).queryByLabelText(/Password/)).toBeNull();
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.com");
    await userEvent.type(within(dialog).getByLabelText("Name"), "New Person");
    const add = within(dialog).getByRole("button", { name: "Add person" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    await userEvent.type(within(dialog).getByLabelText("Name"), "{Enter}");
    expect(api.writes()).toEqual([]);
    await act(async () => release());
    expect(await within(dialog).findByLabelText("Password")).toBeTruthy();
    expect(add.disabled).toBe(false);
    await userEvent.click(add);
    expect(within(dialog).getByRole("alert").textContent).toMatch(/only way they can sign in/);
    expect(api.writes()).toEqual([]);
  });

  it("drops a typed password that single sign-on-only settings hid mid-edit", async () => {
    let config = passwordAndSso;
    const api = mockApi({ "GET /api/auth/config": () => config(), "GET /api/users": people, "POST /api/users": (b) => ({ ...sam, ...(b as object), id: "u_new" }) });
    const { client } = renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    await userEvent.click(screen.getByRole("button", { name: "Add person" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(await within(dialog).findByLabelText("Password (optional)"), "short");
    await userEvent.type(within(dialog).getByLabelText("Email"), "new@example.com");
    await userEvent.type(within(dialog).getByLabelText("Name"), "New Person");
    config = ssoOnly;
    await act(() => client.refetchQueries({ queryKey: ["auth", "config"] }));
    await waitFor(() => expect(within(dialog).queryByLabelText(/Password/)).toBeNull());
    expect(within(dialog).getByText(/They sign in with Pocket ID, using this email address/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Add person" }));
    await screen.findByText("New Person added.");
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/users", body: { email: "new@example.com", name: "New Person", role: "member" } }]);
  });

  it("closes off an open password dialog when the server stops allowing passwords", async () => {
    let config = passwordAndSso;
    const api = mockApi({ "GET /api/auth/config": () => config(), "GET /api/users": () => ({ items: [testAdmin, testMember] }), "PATCH /api/users/:id": () => testMember });
    const { client } = renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    await waitFor(async () => {
      await userEvent.click(screen.getByRole("button", { name: "Actions for Mo Member" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Reset password" }));
    });
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("New password"), "a fresh password");
    config = ssoOnly;
    await act(() => client.refetchQueries({ queryKey: ["auth", "config"] }));
    await waitFor(() => expect(within(dialog).queryByLabelText("New password")).toBeNull());
    expect(within(dialog).getByText("This server no longer allows signing in with a password. Mo Member signs in with Pocket ID.")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Save password" })).toBeNull();
    expect(api.writes()).toEqual([]);
  });

  it("pauses password actions when the sign-in options fail to load, and lets the admin retry and recover", async () => {
    let fail = true;
    const api = mockApi({
      "GET /api/auth/config": () => (fail ? apiError(503, "unavailable", "The server is starting. Try again in a moment.") : passwordOnly()),
      "GET /api/users": () => ({ items: [testAdmin, sam] }),
      "PATCH /api/users/:id": () => ({ ...sam, hasPassword: true }),
    });
    renderWithProviders(<UsersSection />);
    await screen.findByRole("list", { name: "People" });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't check how people sign in on this server");
    expect(screen.queryByText("Can't sign in")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Sam Reyes" }));
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Make admin", "Disable", "Remove"]);
    await userEvent.keyboard("{Escape}");
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Can't sign in")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Sam Reyes" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Set password" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("New password"), "a fresh password");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save password" }));
    await screen.findByText("Password for Sam Reyes changed.");
    expect(api.writes()).toEqual([{ method: "PATCH", path: "/api/users/u_sam", body: { password: "a fresh password" } }]);
  });

  it("shows the server's guard message when the last admin would be demoted", async () => {
    mockApi({
      "GET /api/users": people,
      "PATCH /api/users/:id": () => apiError(409, "last_admin", "The last admin cannot be removed or made a member."),
    });
    renderWithProviders(<UsersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Ada Admin" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Make member" }));
    expect(await screen.findByText("The last admin cannot be removed or made a member.")).toBeTruthy();
  });

  it("changes role, disables, enables and sets a password for a single sign-on account", async () => {
    const api = mockApi({ "GET /api/auth/config": passwordAndSso, "GET /api/users": people, "PATCH /api/users/:id": (b) => ({ ...testMember, ...(b as object) }) });
    renderWithProviders(<UsersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Mo Member" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Make admin" }));
    await screen.findByText("Mo Member is now an admin.");
    await userEvent.click(screen.getByRole("button", { name: "Actions for Mo Member" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Disable" }));
    await screen.findByText("Mo Member can no longer sign in. Their routines and webhooks are turned off and stay off if you enable them again.");
    await userEvent.click(screen.getByRole("button", { name: "Actions for Sam Reyes" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Enable" }));
    await userEvent.click(screen.getByRole("button", { name: "Actions for Sam Reyes" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Set password" }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("New password"), "a fresh password");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save password" }));
    await screen.findByText("Password for Sam Reyes changed.");
    expect(api.writes().map((w) => [w.path, w.body])).toEqual([
      ["/api/users/u_member", { role: "admin" }],
      ["/api/users/u_member", { disabled: true }],
      ["/api/users/u_sam", { disabled: false }],
      ["/api/users/u_sam", { password: "a fresh password" }],
    ]);
  });

  it("removes a person, and shows the guard message when the server refuses", async () => {
    let refuse = true;
    mockApi({
      "GET /api/users": people,
      "DELETE /api/users/:id": () => (refuse ? apiError(409, "last_admin", "The last admin cannot be removed.") : { ok: true }),
    });
    renderWithProviders(<UsersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Ada Admin" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
    expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toBe("The last admin cannot be removed.");
    refuse = false;
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
    await screen.findByText("Ada Admin removed.");
    vi.restoreAllMocks();
  });
});
