import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthConfig, LoginResult } from "@botyard/core";
import { getApiBaseUrl, getSessionToken, setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { endSession } from "../../lib/session.ts";
import { beginSsoFlow, challengeFor, hasPendingSsoFlow } from "../../lib/sso.ts";
import { renderApp } from "../../test/app.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";

afterEach(() => {
  resetFetch();
  sessionStorage.clear();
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

  it("does not send a browser on another origin than the API to single sign-on it cannot finish", async () => {
    setApiBaseUrl("https://api.example.com");
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, protocol: "http:", origin: window.location.origin, href: window.location.href });
    renderApp("/sign-in");
    expect(await screen.findByLabelText("Password")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(
      "Signing in with Pocket ID only works when Botyard is opened from the server's own address. Here, sign in with your email and password.",
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it("explains why a browser on another origin than the API cannot sign in when only single sign-on is on", async () => {
    setApiBaseUrl("https://api.example.com");
    mockApi({ "GET /api/auth/config": () => config({ local: { enabled: false }, oidc: { enabled: true, name: "Pocket ID" } }) });
    renderApp("/sign-in");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("only works when Botyard is opened from the server's own address, and this server has passwords turned off");
    expect(alert.textContent).not.toContain("no way to sign in");
    expect(screen.queryByRole("button", { name: /Continue with/ })).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("keeps single sign-on in the desktop app when its server is on another address", async () => {
    const openExternal = vi.fn(async () => {});
    (globalThis as { botyardDesktop?: unknown }).botyardDesktop = { openExternal };
    setApiBaseUrl("https://api.example.com");
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    renderApp("/sign-in");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Pocket ID" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(1));
    const opened = new URL((openExternal.mock.calls[0] as unknown as [string])[0]);
    expect(opened.origin + opened.pathname).toBe("https://api.example.com/api/auth/oidc/start");
    expect(opened.searchParams.get("redirect")).toBe("botyard://auth");
    expect(screen.queryByText(/only works when Botyard is opened/)).toBeNull();
  });

  it("opens the system browser for single sign-on in the desktop app", async () => {
    const openExternal = vi.fn(async () => {});
    (globalThis as { botyardDesktop?: unknown }).botyardDesktop = { openExternal };
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    renderApp("/sign-in");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Pocket ID" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(1));
    const opened = new URL((openExternal.mock.calls[0] as unknown as [string])[0]);
    expect(opened.origin + opened.pathname).toBe(`${location.origin}/api/auth/oidc/start`);
    expect(opened.searchParams.get("redirect")).toBe("botyard://auth");
    // The challenge is the SHA-256 of the verifier this device kept; the verifier itself never leaves.
    const flow = JSON.parse(sessionStorage.getItem("botyard.ssoFlow")!) as { verifier: string };
    expect(flow.verifier.length).toBeGreaterThanOrEqual(43);
    expect(opened.searchParams.get("challenge")).toBe(await challengeFor(flow.verifier));
    expect(opened.href).not.toContain(flow.verifier);
    expect(screen.getByRole("status").textContent).toMatch(/Finish signing in in your browser/);
    // Cancelling forgets the flow, so a code arriving later is not traded.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(hasPendingSsoFlow()).toBe(false);
  });

  it("goes to first-run setup when the server has no users", async () => {
    mockApi({ "GET /api/auth/config": () => config({ setupRequired: true }), "GET /api/auth/me": () => signedOut() });
    const { router } = renderApp("/chats");
    expect(await screen.findByRole("heading", { name: "Set up Botyard" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/setup");
  });
});

describe("first sign-in through the identity provider", () => {
  it("offers it to the admin the server names, with the setup code as the other way in", async () => {
    mockApi({
      "GET /api/auth/config": () => config({ setupRequired: true, oidc: { enabled: true, name: "Microsoft", namesAdmins: true } }),
      "GET /api/auth/me": () => signedOut(),
    });
    const { router } = renderApp("/chats");
    expect(await screen.findByRole("button", { name: "Continue with Microsoft" })).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    await userEvent.click(screen.getByRole("link", { name: /set up with the code/ }));
    expect(await screen.findByLabelText("Setup code")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/setup");
  });

  it("asks for the setup code when the provider names no admins", async () => {
    mockApi({ "GET /api/auth/config": () => config({ setupRequired: true, oidc: { enabled: true, name: "Microsoft" } }), "GET /api/auth/me": () => signedOut() });
    renderApp("/chats");
    expect(await screen.findByLabelText("Setup code")).toBeTruthy();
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

  it("fills in the code from the link's fragment and takes it out of the address bar", async () => {
    const api = mockApi({ "GET /api/auth/config": () => config({ setupRequired: true }), "POST /api/auth/setup": () => login(testAdmin) });
    const { router } = renderApp("/setup#code=ABCDE-FGHJK-MNPQR-STVWX");
    const code = (await screen.findByLabelText("Setup code")) as HTMLInputElement;
    expect(code.value).toBe("ABCDE-FGHJK-MNPQR-STVWX");
    expect(screen.getByText("Filled in from the link in the server log.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Your name"));
    await waitFor(() => expect(router.state.location.hash).toBe(""));
    expect(router.state.location.href).toBe("/setup");

    await userEvent.type(screen.getByLabelText("Your name"), "Ada Admin");
    await userEvent.type(screen.getByLabelText("Email"), "admin@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "long enough password");
    await userEvent.click(screen.getByRole("button", { name: "Create admin account" }));
    await waitFor(() => expect(api.writes()[0]?.body).toMatchObject({ code: "ABCDE-FGHJK-MNPQR-STVWX" }));
  });

  it("ignores a fragment that is not a code and explains where codes come from", async () => {
    mockApi({ "GET /api/auth/config": () => config({ setupRequired: true }) });
    renderApp("/setup#code=%3Cscript%3E");
    const code = (await screen.findByLabelText("Setup code")) as HTMLInputElement;
    expect(code.value).toBe("");
    expect(screen.getByText(/prints a new code in its log each time it starts\. Codes from its last few starts work\./)).toBeTruthy();
    await userEvent.click(screen.getByText("Where do I find it?"));
    expect(screen.getByText('docker compose logs botyard | grep -i "setup code"')).toBeTruthy();
    expect(screen.getByText('kubectl -n <ns> logs deploy/botyard-server | grep -i "setup code"')).toBeTruthy();
    expect(screen.getByText("pnpm dev")).toBeTruthy();
  });

  it("offers sign-in when the workspace was already set up", async () => {
    let done = false;
    mockApi({
      "GET /api/auth/config": () => config({ setupRequired: !done }),
      "GET /api/auth/me": () => signedOut(),
      "POST /api/auth/setup": () => {
        done = true;
        return apiError(409, "setup_done", "This workspace is already set up. Sign in with your account.");
      },
    });
    const { router } = renderApp("/setup");
    await userEvent.type(await screen.findByLabelText("Setup code"), "ABCDE-FGHJK-MNPQR-STVWX");
    await userEvent.type(screen.getByLabelText("Your name"), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "admin@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "long enough password");
    await userEvent.click(screen.getByRole("button", { name: "Create admin account" }));
    expect((await screen.findByRole("alert")).textContent).toContain("This workspace is already set up.");
    await userEvent.click(screen.getByRole("link", { name: "Sign in" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
  });
});

describe("session end", () => {
  it("returns to sign-in on a 401 mid-session, saying the session ended and keeping the place", async () => {
    mockApi({ "GET /api/auth/config": () => config(), "GET /api/auth/me": () => testMember });
    const { router } = renderApp("/chats?x=1");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    sessionStorage.setItem("botyard.chat.draft.kept", "half-written");
    act(() => endSession("expired"));
    expect(await screen.findByText(/Your session ended/)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(router.state.location.search).toMatchObject({ redirect: "/chats?x=1", reason: "expired" });
    // The same person signs back in and comes back to it.
    expect(sessionStorage.getItem("botyard.chat.draft.kept")).toBe("half-written");
    sessionStorage.clear();
  });

  it("says you're signed out after signing out", async () => {
    mockApi({ "GET /api/auth/config": () => config(), "GET /api/auth/me": () => testMember });
    renderApp("/chats");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    sessionStorage.setItem("botyard.chat.draft.legacy", "old draft");
    sessionStorage.setItem("botyard.chat.draft.another", "another draft");
    sessionStorage.setItem("unrelated", "keep");
    act(() => endSession("signed-out"));
    expect(await screen.findByText("You're signed out.")).toBeTruthy();
    await waitFor(() => expect(sessionStorage.length).toBe(1));
    expect(sessionStorage.getItem("unrelated")).toBe("keep");
  });

  it("keeps the app usable when the server is down", async () => {
    mockApi({ "GET /api/auth/me": () => new Response("Bad Gateway", { status: 502 }) });
    renderApp("/chats");
    expect(await screen.findByText("Couldn't reach the server")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("single sign-on return (desktop and mobile)", () => {
  const verifierOf = () => (JSON.parse(sessionStorage.getItem("botyard.ssoFlow")!) as { verifier: string }).verifier;

  it("ignores a code when no sign-in was started on this device", async () => {
    setApiBaseUrl("https://botyard.example.com");
    const api = mockApi({ "POST /api/auth/exchange": () => login(), "GET /api/auth/me": () => signedOut() });
    const { router } = renderApp("/auth?code=attacker1234567");
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in link was not started from this device.");
    expect(api.calls).toEqual([]);
    expect(getSessionToken()).toBeNull();
    // The code is dropped from the address, so a reload does not try it either.
    await waitFor(() => expect(router.state.location.href).toBe("/auth"));
  });

  it("trades the code with this device's verifier and goes back where the person was", async () => {
    setApiBaseUrl("https://botyard.example.com");
    await beginSsoFlow("/chats?from=sso");
    const verifier = verifierOf();
    const api = mockApi({ "POST /api/auth/exchange": () => login(), "GET /api/auth/me": () => signedOut() });
    const { router } = renderApp("/auth?code=abc123def456");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(router.state.location.href).toBe("/chats?from=sso");
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/auth/exchange", body: { code: "abc123def456", verifier } }]);
    expect(getSessionToken()).toBe("tok_secret");
  });

  it("does not replay a finished sign-in when the same link arrives again", async () => {
    setApiBaseUrl("https://botyard.example.com");
    await beginSsoFlow("/chats");
    const api = mockApi({ "POST /api/auth/exchange": () => login(), "GET /api/auth/me": () => signedOut() });
    const first = renderApp("/auth?code=replay1234567");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    first.unmount();
    // The same link again, with no flow pending: refused, and nothing is sent.
    renderApp("/auth?code=replay1234567");
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in link was not started from this device.");
    expect(api.writes()).toHaveLength(1);
  });

  it("uses a verifier once: a second link afterwards is not traded", async () => {
    setApiBaseUrl("https://botyard.example.com");
    await beginSsoFlow("/chats");
    const api = mockApi({ "POST /api/auth/exchange": () => apiError(400, "invalid_code", "This sign-in link has expired or was already used. Sign in again.") });
    const first = renderApp("/auth?code=first12345678");
    expect((await screen.findByRole("alert")).textContent).toMatch(/expired or was already used/);
    expect(hasPendingSsoFlow()).toBe(false);
    first.unmount();
    renderApp("/auth?code=second1234567");
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in link was not started from this device.");
    expect(api.writes()).toHaveLength(1);
  });

  it("asks before replacing a signed-in account, and signs out first", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_current");
    await beginSsoFlow("/chats");
    const verifier = verifierOf();
    const api = mockApi({
      "GET /api/auth/me": () => testAdmin,
      "POST /api/auth/logout": () => ({ ok: true }),
      "POST /api/auth/exchange": () => login(),
    });
    renderApp("/auth?code=switch1234567");
    expect(await screen.findByText(/You are signed in as/)).toBeTruthy();
    expect(screen.getByText("admin@example.com")).toBeTruthy();
    expect(screen.getByText(/Sign out and continue\?/)).toBeTruthy();
    expect(api.writes()).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Sign out and continue" }));
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(api.writes().map((c) => c.path)).toEqual(["/api/auth/logout", "/api/auth/exchange"]);
    expect(api.writes()[1]!.body).toEqual({ code: "switch1234567", verifier });
    expect(getSessionToken()).toBe("tok_secret");
  });

  it("stays signed in when the person declines, and forgets the flow", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_current");
    await beginSsoFlow("/chats");
    const api = mockApi({ "GET /api/auth/me": () => testAdmin, "POST /api/auth/exchange": () => login() });
    renderApp("/auth?code=decline1234567");
    await userEvent.click(await screen.findByRole("button", { name: "Stay signed in" }));
    expect(await screen.findByText("Signed in as Ada Admin")).toBeTruthy();
    expect(api.writes()).toEqual([]);
    expect(hasPendingSsoFlow()).toBe(false);
    expect(getSessionToken()).toBe("tok_current");
  });

  it("explains a used or expired code", async () => {
    await beginSsoFlow("/chats");
    mockApi({ "GET /api/auth/me": () => signedOut(), "POST /api/auth/exchange": () => apiError(401, "invalid_code", "This sign-in link has expired.") });
    renderApp("/auth?code=zzz123def456");
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in link has expired.");
    await waitFor(() => expect(screen.getByRole("link", { name: "Back to sign in" })).toBeTruthy());
  });
});

describe("single sign-on failures (authError)", () => {
  it("shows the reason on the sign-in screen", async () => {
    await beginSsoFlow("/chats");
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    renderApp("/sign-in?authError=no_account");
    expect((await screen.findByRole("alert")).textContent).toBe("There's no Botyard account for you yet. Ask your workspace admin to add you.");
    expect(hasPendingSsoFlow()).toBe(false);
  });

  it("sends an app link's failure to the sign-in screen", async () => {
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    const { router } = renderApp("/auth?authError=sso_cancelled");
    expect((await screen.findByRole("alert")).textContent).toBe("Single sign-on was cancelled. Try again when you're ready.");
    expect(router.state.location.pathname).toBe("/sign-in");
  });

  it("lifts a browser flow's failure out of the page it returned to", async () => {
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }), "GET /api/auth/me": () => signedOut() });
    const { router } = renderApp("/chats/c1?authError=invalid_state");
    expect((await screen.findByRole("alert")).textContent).toMatch(/expired or was started somewhere else/);
    expect(router.state.location.search).toMatchObject({ redirect: "/chats/c1" });
  });

  it("gives a generic sentence for an unknown or malformed code", async () => {
    mockApi({ "GET /api/auth/config": () => config() });
    renderApp("/sign-in?authError=%3Cscript%3E");
    expect((await screen.findByRole("alert")).textContent).toBe("Single sign-on didn't finish. Try again, or ask your workspace admin if it keeps happening.");
  });
});

describe("single sign-on on mobile (appUrlOpen)", () => {
  function fakeCapacitor() {
    const listeners: Record<string, (e: { url: string }) => void> = {};
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        App: {
          addListener: (event: string, cb: (e: { url: string }) => void) => {
            listeners[event] = cb;
            return { remove: () => delete listeners[event] };
          },
          exitApp: () => {},
        },
      },
    };
    return { open: (url: string) => act(() => listeners.appUrlOpen?.({ url })) };
  }
  afterEach(() => delete (globalThis as { Capacitor?: unknown }).Capacitor);

  it("ignores a link that this app did not start", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_current");
    const cap = fakeCapacitor();
    const api = mockApi({ "GET /api/auth/me": () => testMember, "POST /api/auth/exchange": () => login(testAdmin) });
    renderApp("/chats");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    cap.open("botyard://auth?code=attacker1234567");
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in link was not started from this device.");
    expect(api.writes()).toEqual([]);
    expect(getSessionToken()).toBe("tok_current");
  });

  it("finishes a sign-in the app started, and shows a failed one", async () => {
    setApiBaseUrl("https://botyard.example.com");
    const cap = fakeCapacitor();
    const api = mockApi({
      "GET /api/auth/config": () => config({ local: { enabled: false }, oidc: { enabled: true, name: "Pocket ID" } }),
      "GET /api/auth/me": () => signedOut(),
      "POST /api/auth/exchange": () => login(),
    });
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, protocol: "http:", origin: window.location.origin, href: window.location.href });
    renderApp("/sign-in");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Pocket ID" }));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(new URL(assign.mock.calls[0]![0] as string).searchParams.get("challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);

    cap.open("botyard://auth?authError=sso_cancelled");
    expect((await screen.findByRole("alert")).textContent).toMatch(/cancelled/);
    expect(hasPendingSsoFlow()).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Continue with Pocket ID" }));
    await waitFor(() => expect(hasPendingSsoFlow()).toBe(true));
    cap.open("botyard://auth?code=good12345678");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(api.writes()).toHaveLength(1);
  });
});

describe("single sign-on in the apps keeps the page it was started for", () => {
  function fakeCapacitor() {
    const listeners: Record<string, (e: { url: string }) => void> = {};
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        App: {
          addListener: (event: string, cb: (e: { url: string }) => void) => {
            listeners[event] = cb;
            return { remove: () => delete listeners[event] };
          },
          exitApp: () => {},
        },
      },
    };
    return { open: (url: string) => act(() => listeners.appUrlOpen?.({ url })) };
  }
  afterEach(() => delete (globalThis as { Capacitor?: unknown }).Capacitor);
  const flowRedirect = () => (JSON.parse(sessionStorage.getItem("botyard.ssoFlow")!) as { redirect: string }).redirect;

  it("mobile: cancel, retry, and land on /chats?tab=inbox", async () => {
    setApiBaseUrl("https://botyard.example.com");
    const cap = fakeCapacitor();
    const api = mockApi({
      "GET /api/auth/config": () => config({ local: { enabled: false }, oidc: { enabled: true, name: "Pocket ID" } }),
      "GET /api/auth/me": () => signedOut(),
      "POST /api/auth/exchange": () => login(),
    });
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign: vi.fn(), protocol: "http:", origin: window.location.origin, href: window.location.href });
    const { router } = renderApp("/sign-in?redirect=%2Fchats%3Ftab%3Dinbox");
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Pocket ID" }));
    await waitFor(() => expect(hasPendingSsoFlow()).toBe(true));
    expect(flowRedirect()).toBe("/chats?tab=inbox");

    cap.open("botyard://auth?authError=sso_cancelled");
    expect((await screen.findByRole("alert")).textContent).toMatch(/cancelled/);
    expect(hasPendingSsoFlow()).toBe(false);
    expect(router.state.location.search).toMatchObject({ redirect: "/chats?tab=inbox" });

    await userEvent.click(screen.getByRole("button", { name: "Continue with Pocket ID" }));
    await waitFor(() => expect(hasPendingSsoFlow()).toBe(true));
    expect(flowRedirect()).toBe("/chats?tab=inbox");
    cap.open("botyard://auth?code=good12345678");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(router.state.location.href).toBe("/chats?tab=inbox");
    expect(api.writes()).toHaveLength(1);
    // Used up by the successful sign-in.
    expect(hasPendingSsoFlow()).toBe(false);
  });

  it("desktop: a failure on /auth keeps the page, and a retry returns there", async () => {
    const openExternal = vi.fn(async () => {});
    (globalThis as { botyardDesktop?: unknown }).botyardDesktop = { openExternal };
    setApiBaseUrl("https://botyard.example.com");
    mockApi({
      "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }),
      "GET /api/auth/me": () => signedOut(),
      "POST /api/auth/exchange": () => login(),
    });
    await beginSsoFlow("/chats?tab=inbox");
    // The desktop shell turns botyard://auth?authError=… into this address.
    const { router } = renderApp("/auth?authError=sso_cancelled");
    expect((await screen.findByRole("alert")).textContent).toMatch(/cancelled/);
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(router.state.location.search).toMatchObject({ redirect: "/chats?tab=inbox" });
    expect(hasPendingSsoFlow()).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Continue with Pocket ID" }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(1));
    expect(flowRedirect()).toBe("/chats?tab=inbox");
    await act(() => router.navigate({ to: "/auth", search: { code: "desk12345678" }, replace: true }));
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(router.state.location.href).toBe("/chats?tab=inbox");
    expect(hasPendingSsoFlow()).toBe(false);
  });

  it("never carries an unsafe saved page into the sign-in screen", async () => {
    sessionStorage.setItem("botyard.ssoFlow", JSON.stringify({ verifier: "v".repeat(43), redirect: "https://evil.example/chats", startedAt: Date.now(), server: getApiBaseUrl() }));
    mockApi({ "GET /api/auth/config": () => config({ oidc: { enabled: true, name: "Pocket ID" } }) });
    const { router } = renderApp("/auth?authError=sso_cancelled");
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(router.state.location.search).toMatchObject({ redirect: "/chats" });
    expect(JSON.stringify(router.state.location.search)).not.toContain("evil");
  });

  it("forgets a pending sign-on when this device signs out", async () => {
    setSessionToken("tok_current");
    setApiBaseUrl("https://botyard.example.com");
    mockApi({ "GET /api/auth/config": () => config(), "GET /api/auth/me": () => testMember });
    renderApp("/chats");
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    await beginSsoFlow("/chats?tab=inbox");
    act(() => endSession("signed-out"));
    expect(await screen.findByLabelText("Email")).toBeTruthy();
    expect(hasPendingSsoFlow()).toBe(false);
  });
});

describe("server address on the sign-in screen", () => {
  it("refuses an address that would send the token elsewhere", async () => {
    setApiBaseUrl("https://botyard.example.com");
    mockApi({ "GET /api/auth/config": () => config() });
    renderApp("/sign-in");
    await userEvent.click(await screen.findByRole("button", { name: "Change" }));
    const field = screen.getByLabelText("Server address");
    await userEvent.clear(field);
    await userEvent.type(field, "//evil.example.com");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText(/Enter the full address, starting with https:\/\//)).toBeTruthy();
    expect(localStorage.getItem("botyard.apiBaseUrl")).toBe("https://botyard.example.com");
  });
});

describe("the gate during a redirect", () => {
  it("never renders a protected page outside the gate while sending a signed-out visitor to sign-in", async () => {
    const { useViewer } = await import("../../lib/viewer.tsx");
    function Protected() {
      useViewer();
      return <p>Protected page</p>;
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi({ "GET /api/auth/config": () => config(), "GET /api/auth/me": () => signedOut() });
    const { router } = renderApp("/bots", { "/bots": Protected });
    expect(await screen.findByLabelText("Email")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(errors.mock.calls.flat().map(String).join("\n")).not.toMatch(/useViewer\(\) needs a <ViewerProvider>/);
  });
});
