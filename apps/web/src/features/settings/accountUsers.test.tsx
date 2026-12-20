import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@botyard/core";
import { endSession, onSignedOut } from "../../lib/session.ts";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { AccountPage } from "../account/AccountPage.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import { UsersSection } from "./UsersSection.tsx";

afterEach(resetFetch);

const sam: PublicUser = { ...testMember, id: "u_sam", name: "Sam Reyes", email: "sam@example.com", hasPassword: false };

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
    await screen.findByText("Password changed.");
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
    mockApi({ "PATCH /api/auth/me": () => apiError(400, "wrong_password", "Your current password isn't right.") });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    await userEvent.type(await screen.findByLabelText("Current password"), "nope");
    await userEvent.type(screen.getByLabelText("New password"), "brand new password");
    await userEvent.type(screen.getByLabelText("Repeat new password"), "brand new password");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Your current password isn't right.");
  });

  it("lets a single sign-on account set a first password without a current one", async () => {
    const api = mockApi({ "PATCH /api/auth/me": () => ({ ...sam, hasPassword: true }) });
    renderWithProviders(<AccountPage />, undefined, { viewer: sam });
    expect(await screen.findByText(/You sign in with single sign-on/)).toBeTruthy();
    expect(screen.queryByLabelText("Current password")).toBeNull();
    await userEvent.type(screen.getByLabelText("New password"), "brand new password");
    await userEvent.type(screen.getByLabelText("Repeat new password"), "brand new password");
    await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    await waitFor(() => expect(api.writes()[0]!.body).toEqual({ newPassword: "brand new password" }));
  });
});

describe("Users", () => {
  const people = () => ({ items: [testAdmin, testMember, { ...sam, disabled: true }] });

  it("lists people with role and status, marking you", async () => {
    const api = mockApi({ "GET /api/users": () => ({ items: people().items.map((user) => ({ ...user, picture: { id: "pic" } })) }) });
    renderWithProviders(<UsersSection />);
    const list = await screen.findByRole("list", { name: "People" });
    expect(api.calls.map((call) => call.path)).toEqual(["/api/users"]);
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/Ada Admin\(you\).*Admin/),
      expect.stringMatching(/Mo Member.*Member/),
      expect.stringMatching(/Sam Reyes.*Disabled.*Member/),
    ]);
  });

  it("adds a person with a role and an optional password", async () => {
    const api = mockApi({ "GET /api/users": people, "POST /api/users": (b) => ({ ...testMember, ...(b as object), id: "u_new", hasPassword: true }) });
    renderWithProviders(<UsersSection />);
    await userEvent.click(await screen.findByRole("button", { name: "Add person" }));
    const dialog = screen.getByRole("dialog");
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

  it("changes role, disables, enables and resets a password", async () => {
    const api = mockApi({ "GET /api/users": people, "PATCH /api/users/:id": (b) => ({ ...testMember, ...(b as object) }) });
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
