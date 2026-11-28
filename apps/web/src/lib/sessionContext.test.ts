import { afterEach, describe, expect, it, vi } from "vitest";
import { api, authedFetch } from "./api.ts";
import { apiUrl, getSessionToken, rememberSession, setApiBaseUrl, setSessionToken } from "./connection.ts";
import { captureSession, endSession, isCurrentSession, onSignedOut, SessionChangedError, withinSession } from "./session.ts";
import { apiError, mockApi, resetFetch } from "../test/mockApi.ts";

// Synthetic credentials only; none of these values are real or printed.
const ADA_TOKEN = "tok_fixture_ada";
const MO_TOKEN = "tok_fixture_mo";

afterEach(() => {
  resetFetch();
  setApiBaseUrl(null);
  setSessionToken(null);
  vi.restoreAllMocks();
});

/** A response the test releases when it chooses, to put a session change in between. */
function held() {
  let release!: (value: unknown) => void;
  const answer = new Promise<unknown>((resolve) => (release = resolve));
  return { answer, release };
}

function listenForSignOut() {
  const ended = vi.fn();
  const stop = onSignedOut(ended);
  return { ended, stop };
}

describe("session tickets", () => {
  it("a 401 for the current session still ends it (bearer)", async () => {
    setApiBaseUrl("https://botyard.example.com");
    rememberSession(ADA_TOKEN);
    mockApi({ "GET /api/settings": () => apiError(401, "unauthorized", "Sign in to continue.") });
    const { ended, stop } = listenForSignOut();
    await expect(api.settings.get()).rejects.toMatchObject({ status: 401 });
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ended.mock.calls[0]![0]).toBe("expired");
    expect(ended.mock.calls[0]![1]).toMatchObject({ server: "https://botyard.example.com", credential: "bearer" });
    expect(getSessionToken()).toBeNull();
    stop();
  });

  it("a 401 for the current session still ends it (cookie)", async () => {
    rememberSession(ADA_TOKEN);
    mockApi({ "GET /api/settings": () => apiError(401, "unauthorized", "Sign in to continue.") });
    const { ended, stop } = listenForSignOut();
    await expect(api.settings.get()).rejects.toMatchObject({ status: 401 });
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ended.mock.calls[0]![1]).toMatchObject({ server: "", credential: "cookie" });
    stop();
  });

  it("a late 401 from before someone else signed in leaves the new bearer session alone", async () => {
    setApiBaseUrl("https://botyard.example.com");
    rememberSession(ADA_TOKEN);
    const settings = held();
    mockApi({ "GET /api/settings": () => settings.answer });
    const { ended, stop } = listenForSignOut();
    const pending = api.settings.get();
    rememberSession(MO_TOKEN);
    settings.release(apiError(401, "unauthorized", "Sign in to continue."));
    await expect(pending).rejects.toMatchObject({ status: 401 });
    expect(ended).not.toHaveBeenCalled();
    expect(getSessionToken()).toBe(MO_TOKEN);
    stop();
  });

  it("a late 401 from before a sign-in leaves the new cookie session alone, even for the same person", async () => {
    rememberSession(ADA_TOKEN);
    const picture = held();
    mockApi({ "GET /api/auth/me/picture": () => picture.answer });
    const { ended, stop } = listenForSignOut();
    const pending = authedFetch(apiUrl("/api/auth/me/picture"));
    // Same account signs in again: still a new session.
    rememberSession(ADA_TOKEN);
    picture.release(apiError(401, "unauthorized", "Sign in to continue."));
    expect((await pending).status).toBe(401);
    expect(ended).not.toHaveBeenCalled();
    stop();
  });

  it("a late 401 from the previous server is ignored", async () => {
    setApiBaseUrl("https://one.example.com");
    rememberSession(ADA_TOKEN);
    const settings = held();
    mockApi({ "GET /api/settings": () => settings.answer });
    const { ended, stop } = listenForSignOut();
    const pending = api.settings.get();
    setApiBaseUrl("https://two.example.com");
    rememberSession(MO_TOKEN);
    settings.release(apiError(401, "unauthorized", "Sign in to continue."));
    await expect(pending).rejects.toMatchObject({ status: 401 });
    expect(ended).not.toHaveBeenCalled();
    expect(getSessionToken()).toBe(MO_TOKEN);
    stop();
  });

  it("notices another tab replacing the bearer token", () => {
    setApiBaseUrl("https://botyard.example.com");
    rememberSession(ADA_TOKEN);
    const ticket = captureSession();
    expect(isCurrentSession(ticket)).toBe(true);
    setSessionToken(MO_TOKEN);
    expect(isCurrentSession(ticket)).toBe(false);
  });

  it("aborts the old session's signal when it ends, and only the first ending counts", () => {
    rememberSession(ADA_TOKEN);
    const ticket = captureSession();
    const { ended, stop } = listenForSignOut();
    expect(endSession("signed-out", ticket)).toBe(true);
    expect(ticket.signal.aborted).toBe(true);
    expect(endSession("expired", ticket)).toBe(false);
    expect(ended).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("withinSession", () => {
  it("passes results and errors through while the session lasts", async () => {
    rememberSession(ADA_TOKEN);
    await expect(withinSession(async () => 1)).resolves.toBe(1);
    await expect(withinSession(async () => Promise.reject(new Error("plain")))).rejects.toThrow("plain");
  });

  it("turns a success or a failure that lands after a sign-in into SessionChangedError", async () => {
    rememberSession(ADA_TOKEN);
    const ok = held();
    const success = withinSession(() => ok.answer);
    const bad = held();
    const failure = withinSession(() => bad.answer.then(() => Promise.reject(new Error("Your session has ended."))));
    rememberSession(MO_TOKEN);
    ok.release({ id: "u_admin" });
    bad.release(undefined);
    await expect(success).rejects.toBeInstanceOf(SessionChangedError);
    await expect(failure).rejects.toBeInstanceOf(SessionChangedError);
  });
});
