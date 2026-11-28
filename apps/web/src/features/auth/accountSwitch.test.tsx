/**
 * Switching accounts in one tab (Ada signs out, Mo signs in) while Ada's
 * requests are still out. Their answers must not touch Mo's session, cache or drafts.
 */
import { useQuery } from "@tanstack/react-query";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthConfig, LoginResult, PublicUser } from "@botyard/core";
import { api as client } from "../../lib/api.ts";
import { getApiBaseUrl, getSessionToken, setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { qk } from "../../lib/queryKeys.ts";
import { endSession, onSignedOut } from "../../lib/session.ts";
import { renderApp } from "../../test/app.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin as ada, testMember as mo } from "../../test/viewers.ts";
import { AccountPage } from "../account/AccountPage.tsx";
import { preparePicture } from "../account/picture.ts";
import { beginSsoFlow, hasPendingSsoFlow, takeSsoFlow } from "../../lib/sso.ts";

vi.mock("../account/picture.ts", async (original) => ({
  ...(await original<typeof import("../account/picture.ts")>()),
  preparePicture: vi.fn(),
}));

afterEach(() => {
  resetFetch();
  sessionStorage.clear();
  setApiBaseUrl(null);
  setSessionToken(null);
  vi.restoreAllMocks();
});

const config: AuthConfig = { setupRequired: false, local: { enabled: true }, oidc: { enabled: false, name: "Pocket ID" } };
// Synthetic credentials; never printed.
const login = (user: PublicUser): LoginResult => ({ token: `tok_fixture_${user.id}`, expiresAt: Date.now() + 1e6, user });
const unauthorized = () => apiError(401, "unauthorized", "Sign in to continue.");

function held() {
  let release!: (value: unknown) => void;
  const answer = new Promise<unknown>((resolve) => (release = resolve));
  return { answer, release };
}

const draftKey = (user: PublicUser, conversation: string) => "botyard.chat.draft." + JSON.stringify([getApiBaseUrl(), user.id, conversation]);

/** A page that reads the server settings, like Settings does for an admin. */
function SettingsProbe() {
  const settings = useQuery({ queryKey: qk.settings, queryFn: client.settings.get });
  return <p>{settings.isError ? "Settings failed" : "Settings page"}</p>;
}

/** The server: `who` is whoever the session currently belongs to. */
function server(routes: Record<string, (body: unknown) => unknown> = {}) {
  const state = { who: ada as PublicUser | null };
  const mock = mockApi({
    "GET /api/auth/config": () => config,
    "GET /api/auth/me": () => state.who ?? unauthorized(),
    "POST /api/auth/login": (body) => {
      state.who = (body as { email: string }).email === mo.email ? mo : ada;
      return login(state.who);
    },
    ...routes,
  });
  return { state, mock };
}

async function signIn(user: PublicUser) {
  await userEvent.type(await screen.findByLabelText("Email"), user.email);
  await userEvent.type(screen.getByLabelText("Password"), "synthetic password");
  await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
  expect(await screen.findByText(`Signed in as ${user.name}`)).toBeTruthy();
}

/** Ada signs out (as the event stream would after "sign out everywhere"), and Mo signs in. */
async function switchToMo(state: { who: PublicUser | null }) {
  state.who = null;
  act(() => void endSession("signed-out"));
  await signIn(mo);
}

describe.each([
  ["cookie", null],
  ["bearer", "https://botyard.example.com"],
] as const)("switching from Ada to Mo (%s)", (_mode, base) => {
  it("ignores a 401 for Ada's settings that arrives after Mo signed in", async () => {
    if (base) setApiBaseUrl(base);
    const settings = held();
    const { state } = server({ "GET /api/settings": () => settings.answer });
    const { router } = renderApp("/settings", { "/settings": SettingsProbe });
    expect(await screen.findByText("Signed in as Ada Admin")).toBeTruthy();
    await switchToMo(state);
    settings.release(unauthorized());
    await act(async () => {});
    expect(screen.getByText("Signed in as Mo Member")).toBeTruthy();
    expect(router.state.location.pathname).not.toBe("/sign-in");
    expect(getSessionToken()).toBe(base ? login(mo).token : null);
  });

  it("control: a 401 in Mo's own session still ends it", async () => {
    if (base) setApiBaseUrl(base);
    const { state } = server({ "GET /api/settings": () => unauthorized() });
    const { router } = renderApp("/chats");
    expect(await screen.findByText("Signed in as Ada Admin")).toBeTruthy();
    await switchToMo(state);
    await act(async () => void (await client.settings.get().catch(() => undefined)));
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(getSessionToken()).toBeNull();
  });
});

describe("Ada's account answers after Mo signed in", () => {
  it("a late 'sign out everywhere' answer clears Ada's drafts but not Mo's, and leaves Mo signed in", async () => {
    const logoutAll = held();
    const { state, mock } = server({ "POST /api/auth/logout-all": () => logoutAll.answer });
    const { router } = renderApp("/account", { "/account": AccountPage });
    await userEvent.click(await screen.findByRole("button", { name: "Sign out everywhere" }));
    await switchToMo(state);
    // Written after the switch, so only the late answer can remove it.
    sessionStorage.setItem(draftKey(ada, "c_1"), "Ada's unsent words");
    sessionStorage.setItem(draftKey(mo, "c_2"), "Mo's unsent words");
    logoutAll.release({ ok: true });
    await waitFor(() => expect(sessionStorage.getItem(draftKey(ada, "c_1"))).toBeNull());
    expect(sessionStorage.getItem(draftKey(mo, "c_2"))).toBe("Mo's unsent words");
    expect(screen.getByText("Signed in as Mo Member")).toBeTruthy();
    expect(router.state.location.pathname).not.toBe("/sign-in");
    expect(screen.queryByText(/Couldn't sign out/)).toBeNull();
    expect(mock.writes().map((w) => w.path)).toEqual(["/api/auth/logout-all", "/api/auth/login"]);
  });

  it("signing out on time clears only the signed-out person's drafts on this server", async () => {
    server({ "POST /api/auth/logout": () => ({ ok: true }) });
    const { router } = renderApp("/account", { "/account": AccountPage });
    sessionStorage.setItem(draftKey(ada, "c_1"), "Ada here");
    sessionStorage.setItem(draftKey(mo, "c_2"), "Mo here");
    sessionStorage.setItem("botyard.chat.draft." + JSON.stringify(["https://other.example.com", ada.id, "c_3"]), "Ada elsewhere");
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(sessionStorage.getItem(draftKey(ada, "c_1"))).toBeNull();
    expect(sessionStorage.getItem(draftKey(mo, "c_2"))).toBe("Mo here");
    expect(sessionStorage.length).toBe(2);
  });

  it("a late name change for Ada does not replace Mo in the cache or toast", async () => {
    const save = held();
    const { state } = server({ "PATCH /api/auth/me": () => save.answer });
    const { client: cache } = renderApp("/account", { "/account": AccountPage });
    const name = await screen.findByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Ada Renamed");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    await switchToMo(state);
    save.release({ ...ada, name: "Ada Renamed" });
    await act(async () => {});
    expect(cache.getQueryData<PublicUser>(qk.auth.me)).toEqual(mo);
    expect(screen.getByText("Signed in as Mo Member")).toBeTruthy();
    expect(screen.queryByText("Name saved.")).toBeNull();
  });

  it("a late password change answer does not replace Mo or show Ada's error", async () => {
    const change = held();
    const { state } = server({ "PATCH /api/auth/me": () => change.answer });
    const { client: cache } = renderApp("/account", { "/account": AccountPage });
    await userEvent.type(await screen.findByLabelText("Current password"), "synthetic old one");
    await userEvent.type(screen.getByLabelText("New password"), "synthetic new one");
    await userEvent.type(screen.getByLabelText("Repeat new password"), "synthetic new one");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    await switchToMo(state);
    change.release({ ...ada, updatedAt: ada.updatedAt + 1 });
    await act(async () => {});
    expect(cache.getQueryData<PublicUser>(qk.auth.me)).toEqual(mo);
    expect(screen.getByText("Signed in as Mo Member")).toBeTruthy();
    expect(screen.queryByText(/Password changed/)).toBeNull();
  });

  it("a picture Ada picked is never uploaded to Mo's account", async () => {
    let decoded!: (blob: Blob) => void;
    let decodeSignal: AbortSignal | undefined;
    vi.mocked(preparePicture).mockImplementation((_file, signal) => {
      decodeSignal = signal;
      return new Promise<Blob>((resolve) => (decoded = resolve));
    });
    const { state, mock } = server({ "PUT /api/auth/me/picture": () => ({ ...mo, picture: { id: "pic_x" } }) });
    const { client: cache } = renderApp("/account", { "/account": AccountPage });
    await screen.findByRole("button", { name: "Add a picture" });
    await userEvent.upload(screen.getByLabelText("Picture file"), new File([new Uint8Array([1, 2, 3])], "ada.png", { type: "image/png" }));
    await waitFor(() => expect(decodeSignal).toBeDefined());
    await switchToMo(state);
    expect(decodeSignal!.aborted).toBe(true);
    decoded(new Blob([new Uint8Array([1])], { type: "image/webp" }));
    await act(async () => {});
    expect(mock.calls.some((c) => c.path === "/api/auth/me/picture")).toBe(false);
    expect(cache.getQueryData<PublicUser>(qk.auth.me)).toEqual(mo);
    expect(screen.queryByText("Picture saved.")).toBeNull();
  });
});

describe("the same person signing in again", () => {
  it("ignores the expired session's late 401 and keeps their drafts", async () => {
    const settings = held();
    const { state } = server({ "GET /api/settings": () => settings.answer });
    const { router } = renderApp("/settings", { "/settings": SettingsProbe });
    expect(await screen.findByText("Signed in as Ada Admin")).toBeTruthy();
    sessionStorage.setItem(draftKey(ada, "c_1"), "Ada's unsent words");
    state.who = null;
    act(() => void endSession("expired"));
    await signIn(ada);
    settings.release(unauthorized());
    await act(async () => {});
    expect(screen.getByText("Signed in as Ada Admin")).toBeTruthy();
    expect(router.state.location.pathname).not.toBe("/sign-in");
    expect(sessionStorage.getItem(draftKey(ada, "c_1"))).toBe("Ada's unsent words");
  });
});

describe("changing server", () => {
  it("drops a sign-in answer from the previous server instead of keeping its token", async () => {
    setApiBaseUrl("https://one.example.com");
    const answer = held();
    mockApi({ "GET /api/auth/config": () => config, "POST /api/auth/login": () => answer.answer });
    renderApp("/sign-in");
    await userEvent.type(await screen.findByLabelText("Email"), mo.email);
    await userEvent.type(screen.getByLabelText("Password"), "synthetic password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    act(() => setApiBaseUrl("https://two.example.com"));
    answer.release(login(mo));
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed while signing in/);
    expect(getSessionToken()).toBeNull();
    expect(screen.queryByText("Signed in as Mo Member")).toBeNull();
  });

  it("does not take a single sign-on flow started against another server", async () => {
    setApiBaseUrl("https://one.example.com");
    await beginSsoFlow("/chats");
    expect(hasPendingSsoFlow()).toBe(true);
    setApiBaseUrl("https://two.example.com");
    expect(hasPendingSsoFlow()).toBe(false);
    expect(takeSsoFlow()).toBeNull();
  });

  it("clears the replaced person's drafts when single sign-on replaces them on a cold start", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_fixture_current");
    await beginSsoFlow("/chats");
    mockApi({
      "GET /api/auth/me": () => ada,
      "POST /api/auth/logout": () => ({ ok: true }),
      "POST /api/auth/exchange": () => login(mo),
    });
    sessionStorage.setItem(draftKey(ada, "c_1"), "Ada's words");
    sessionStorage.setItem(draftKey(mo, "c_2"), "Mo's words");
    renderApp("/auth?code=switch1234567");
    await userEvent.click(await screen.findByRole("button", { name: "Sign out and continue" }));
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(sessionStorage.getItem(draftKey(ada, "c_1"))).toBeNull();
    expect(sessionStorage.getItem(draftKey(mo, "c_2"))).toBe("Mo's words");
  });
});

describe("sign-outs and sign-on returns that overlap a new session", () => {
  it("a 401 in Mo's session while Ada's sign-out is still out reads as expired and keeps Mo's drafts", async () => {
    const logoutAll = held();
    const { state } = server({ "POST /api/auth/logout-all": () => logoutAll.answer, "GET /api/settings": () => unauthorized() });
    const { router } = renderApp("/account", { "/account": AccountPage });
    await userEvent.click(await screen.findByRole("button", { name: "Sign out everywhere" }));
    await switchToMo(state);
    sessionStorage.setItem(draftKey(mo, "c_2"), "Mo's unsent words");
    await act(async () => void (await client.settings.get().catch(() => undefined)));
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(router.state.location.search).toMatchObject({ reason: "expired" });
    expect(sessionStorage.getItem(draftKey(mo, "c_2"))).toBe("Mo's unsent words");
    logoutAll.release({ ok: true });
  });

  it("does not end or replace a session another tab started while 'sign out and continue' waited", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_fixture_ada");
    await beginSsoFlow("/chats");
    const logout = held();
    const mock = mockApi({
      "GET /api/auth/me": () => ada,
      "POST /api/auth/logout": () => logout.answer,
      "POST /api/auth/exchange": () => login(mo),
    });
    renderApp("/auth?code=switch1234567");
    await userEvent.click(await screen.findByRole("button", { name: "Sign out and continue" }));
    setSessionToken("tok_fixture_other_tab");
    logout.release({ ok: true });
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed while signing in/);
    expect(getSessionToken()).toBe("tok_fixture_other_tab");
    expect(mock.writes().map((w) => w.path)).toEqual(["/api/auth/logout"]);
  });

  it("a remount after a server change does not take over an exchange still out to the previous server", async () => {
    setApiBaseUrl("https://one.example.com");
    await beginSsoFlow("/chats");
    const exchange = held();
    const mock = mockApi({ "GET /api/auth/me": () => unauthorized(), "POST /api/auth/exchange": () => exchange.answer });
    const first = renderApp("/auth?code=moved1234567");
    await waitFor(() => expect(mock.writes().map((w) => w.path)).toEqual(["/api/auth/exchange"]));
    act(() => setApiBaseUrl("https://two.example.com"));
    first.unmount();
    renderApp("/auth?code=moved1234567");
    // The new screen is up (and has found the exchange still out) before the old server answers.
    await waitFor(() => expect(document.body.textContent).toMatch(/Signing you in|Couldn't sign you in/));
    exchange.release(login(mo));
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed while signing in/);
    expect(getSessionToken()).toBeNull();
    expect(screen.queryByText("Signed in as Mo Member")).toBeNull();
    expect(mock.writes()).toHaveLength(1);
  });

  it("does not wipe a session another tab started after the logout's 401 ended this one", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_fixture_ada");
    await beginSsoFlow("/chats");
    const mock = mockApi({
      "GET /api/auth/me": () => ada,
      "POST /api/auth/logout": () => unauthorized(),
      "POST /api/auth/exchange": () => login(mo),
    });
    renderApp("/auth?code=ended1234567");
    const button = await screen.findByRole("button", { name: "Sign out and continue" });
    // Another tab signs in right after this tab's session has ended, before the logout answer is handled here.
    const off = onSignedOut(() => queueMicrotask(() => setSessionToken("tok_fixture_other_tab")));
    try {
      await userEvent.click(button);
      expect((await screen.findByRole("alert")).textContent).toMatch(/changed while signing in/);
    } finally {
      off();
    }
    expect(getSessionToken()).toBe("tok_fixture_other_tab");
    expect(mock.writes().map((w) => w.path)).toEqual(["/api/auth/logout"]);
  });

  it("control: a logout 401 with nothing else happening still continues to the new account", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_fixture_ada");
    await beginSsoFlow("/chats");
    const mock = mockApi({
      "GET /api/auth/me": () => ada,
      "POST /api/auth/logout": () => unauthorized(),
      "POST /api/auth/exchange": () => login(mo),
    });
    renderApp("/auth?code=plain1234567");
    await userEvent.click(await screen.findByRole("button", { name: "Sign out and continue" }));
    expect(await screen.findByText("Signed in as Mo Member")).toBeTruthy();
    expect(mock.writes().map((w) => w.path)).toEqual(["/api/auth/logout", "/api/auth/exchange"]);
  });

  it("forgets a code's answer that arrived for another server, so a remount cannot replay it", async () => {
    setApiBaseUrl("https://one.example.com");
    await beginSsoFlow("/chats");
    const exchange = held();
    const mock = mockApi({ "GET /api/auth/me": () => unauthorized(), "POST /api/auth/exchange": () => exchange.answer });
    const first = renderApp("/auth?code=late1234567");
    await waitFor(() => expect(mock.writes().map((w) => w.path)).toEqual(["/api/auth/exchange"]));
    act(() => setApiBaseUrl("https://two.example.com"));
    exchange.release(login(mo));
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed while signing in/);
    expect(getSessionToken()).toBeNull();
    first.unmount();
    renderApp("/auth?code=late1234567");
    expect((await screen.findByRole("alert")).textContent).toBe("This sign-in link was not started from this device.");
    expect(getSessionToken()).toBeNull();
    expect(mock.writes()).toHaveLength(1);
  });
});
