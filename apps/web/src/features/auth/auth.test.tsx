import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthConfig, LoginResult } from "@botyard/core";
import { getSessionToken, setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { endSession, setPendingRedirect } from "../../lib/session.ts";
import { renderApp } from "../../test/app.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";

afterEach(() => {
  resetFetch();
  setApiBaseUrl(null);
  setSessionToken(null);
  delete (globalThis as { botyardDesktop?: unknown }).botyardDesktop;
  vi.restoreAllMocks();
});

const config = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  setupRequired: false,
  local: { enabled: true },
  oidc: { enabled: false, name: "Pocket ID" },
  ...over,
});
const login = (user = testMember): LoginResult => ({ token: "tok_secret", expiresAt: Date.now() + 1e6, user });
const signedOut = () => apiError(401, "unauthorized", "Sign in to continue.");

describe("sign-in", () => {
  it("sends a signed-out visitor to sign-in, then back where they were", async () => {
    let me: unknown = signedOut();
    const api = mockApi({
      "GET /api/auth/config": () => config(),
      "GET /api/auth/me": () => me,
      "POST /api/auth/login": () => {
        me = testMember;
        return login();
      },
    });
    const { router } = renderApp("/chats?tab=1");
    expect(await screen.findByLabelText("Email")).toBeTruthy();
    expect(router.state.location.search).toMatchObject({ redirect: "/chats?tab=1" });
    expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();

    await userEvent.type(screen.getByLabelText("Email"), "mo@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(router.state.location.href).toBe("/chats?tab=1");
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/auth/login", body: { email: "mo@example.com", password: "correct horse battery" } }]);
    // Same origin: the cookie is the session; no token is kept on the device.
    expect(getSessionToken()).toBeNull();
  });

  it("stores the bearer token when the API is on another address", async () => {
    setApiBaseUrl("https://botyard.example.com");
    mockApi({ "GET /api/auth/config": () => config(), "POST /api/auth/login": () => login() });
    renderApp("/sign-in");
    await userEvent.type(await screen.findByLabelText("Email"), "mo@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(getSessionToken()).toBe("tok_secret");
  });

  it("shows the server's sentence for a wrong password and clears only the password", async () => {
    mockApi({
      "GET /api/auth/config": () => config(),
      "POST /api/auth/login": () => apiError(401, "invalid_credentials", "That email and password don't match an account."),
    });
    renderApp("/sign-in");
    await userEvent.type(await screen.findByLabelText("Email"), "mo@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "wrong password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That email and password don't match an account.");
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("mo@example.com");
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
  });

  it("explains rate limiting", async () => {
    mockApi({
      "GET /api/auth/config": () => config(),
      "POST /api/auth/login": () => apiError(429, "rate_limited", "Too many sign-in attempts. Try again in 5 minutes."),
    });
    renderApp("/sign-in");
    await userEvent.type(await screen.findByLabelText("Email"), "mo@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Too many sign-in attempts. Try again in 5 minutes.");
  });

  it("offers only single sign-on when passwords are off, and leaves for the identity provider", async () => {
    mockApi({ "GET /api/auth/config": () => config({ local: { enabled: false }, oidc: { enabled: true, name: "Pocket ID" } }) });
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, protocol: "http:", origin: window.location.origin, href: window.location.href });
    renderApp("/sign-in?redirect=%2Fchats%2Fc1");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Pocket ID" }));
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(assign).toHaveBeenCalledWith("/api/auth/oidc/start?redirect=%2Fchats%2Fc1");
  });

  it("offers both when both are on", async () => {
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    renderApp("/sign-in");
    expect(await screen.findByRole("button", { name: "Continue with Pocket ID" })).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
  });

  it("opens the system browser for single sign-on in the desktop app", async () => {
    const openExternal = vi.fn(async () => {});
    (globalThis as { botyardDesktop?: unknown }).botyardDesktop = { openExternal };
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    renderApp("/sign-in");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Pocket ID" }));
    expect(openExternal).toHaveBeenCalledWith(`${location.origin}/api/auth/oidc/start?redirect=botyard%3A%2F%2Fauth`);
    expect(screen.getByRole("status").textContent).toMatch(/Finish signing in in your browser/);
  });

  it("goes to first-run setup when the server has no users", async () => {
    mockApi({ "GET /api/auth/config": () => config({ setupRequired: true }), "GET /api/auth/me": () => signedOut() });
    const { router } = renderApp("/chats");
    expect(await screen.findByRole("heading", { name: "Set up Botyard" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/setup");
  });
});

describe("setup", () => {
  it("creates the first admin with the code from the server log", async () => {
    let setupDone = false;
    const api = mockApi({
      "GET /api/auth/config": () => config({ setupRequired: !setupDone }),
      "POST /api/auth/setup": () => {
        setupDone = true;
        return login(testAdmin);
      },
    });
    renderApp("/setup");
    await userEvent.type(await screen.findByLabelText("Setup code"), " 493-221 ");
    await userEvent.type(screen.getByLabelText("Your name"), "Ada Admin");
    await userEvent.type(screen.getByLabelText("Email"), "admin@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Create admin account" }));
    expect(screen.getByText("Use at least 10 characters.")).toBeTruthy();
    expect(api.writes()).toEqual([]);

    await userEvent.type(screen.getByLabelText("Password"), "-and-longer");
    await userEvent.click(screen.getByRole("button", { name: "Create admin account" }));
    expect(await screen.findByText("Signed in as Ada Admin")).toBeTruthy();
    expect(api.writes()[0]).toEqual({
      method: "POST",
      path: "/api/auth/setup",
      body: { code: "493-221", name: "Ada Admin", email: "admin@example.com", password: "short-and-longer" },
    });
  });

  it("shows a wrong code plainly", async () => {
    mockApi({
      "GET /api/auth/config": () => config({ setupRequired: true }),
      "POST /api/auth/setup": () => apiError(401, "invalid_setup_code", "That setup code isn't right."),
    });
    renderApp("/setup");
    await userEvent.type(await screen.findByLabelText("Setup code"), "nope");
    await userEvent.type(screen.getByLabelText("Your name"), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "admin@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "long enough password");
    await userEvent.click(screen.getByRole("button", { name: "Create admin account" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That setup code isn't right.");
  });
});

describe("session end", () => {
  it("returns to sign-in on a 401 mid-session, saying the session ended and keeping the place", async () => {
    mockApi({ "GET /api/auth/config": () => config(), "GET /api/auth/me": () => testMember });
    const { router } = renderApp("/chats?x=1");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    act(() => endSession("expired"));
    expect(await screen.findByText(/Your session ended/)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(router.state.location.search).toMatchObject({ redirect: "/chats?x=1", reason: "expired" });
  });

  it("says you're signed out after signing out", async () => {
    mockApi({ "GET /api/auth/config": () => config(), "GET /api/auth/me": () => testMember });
    renderApp("/chats");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    act(() => endSession("signed-out"));
    expect(await screen.findByText("You're signed out.")).toBeTruthy();
  });

  it("keeps the app usable when the server is down", async () => {
    mockApi({ "GET /api/auth/me": () => new Response("Bad Gateway", { status: 502 }) });
    renderApp("/chats");
    expect(await screen.findByText("Couldn't reach the server")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("single sign-on return (desktop and mobile)", () => {
  it("trades the one-time code for a session and goes back where the person was", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setPendingRedirect("/chats?from=sso");
    const api = mockApi({ "POST /api/auth/exchange": () => login(), "GET /api/auth/me": () => testMember });
    const { router } = renderApp("/auth?code=abc123def456");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(router.state.location.href).toBe("/chats?from=sso");
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/auth/exchange", body: { code: "abc123def456" } }]);
    expect(getSessionToken()).toBe("tok_secret");
  });

  it("explains a used or expired code", async () => {
    mockApi({ "POST /api/auth/exchange": () => apiError(401, "invalid_code", "This sign-in link has expired.") });
    renderApp("/auth?code=zzz123def456");
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in link has expired.");
    await waitFor(() => expect(screen.getByRole("link", { name: "Back to sign in" })).toBeTruthy());
  });
});
