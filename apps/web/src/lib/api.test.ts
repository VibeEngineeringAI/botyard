import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, authedFetch, errorMessage, setFetch } from "./api.ts";
import { credentialMode, getSessionToken, rememberSession, setApiBaseUrl, setSessionToken } from "./connection.ts";
import { onSignedOut, safeRedirect } from "./session.ts";

function mockFetch(response: () => Response | Promise<Response>) {
  const f = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response());
  setFetch(f as unknown as typeof fetch);
  return f;
}

afterEach(() => {
  setFetch((...a) => globalThis.fetch(...a));
});

describe("api client", () => {
  it("uses the base URL, query string and bearer token", async () => {
    setApiBaseUrl("https://botyard.example.com/");
    setSessionToken("tok_123");
    const f = mockFetch(() => Response.json({ items: [], cursor: "c2" }));
    const res = await api.conversations.messages("conv 1", { latest: true, limit: 50, cursor: "c1" });
    expect(res).toEqual({ items: [], cursor: "c2" });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://botyard.example.com/api/conversations/conv%201/messages?latest=1&limit=50&cursor=c1");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer tok_123");
    expect(init!.method).toBe("GET");
  });

  it("is same-origin with no token by default", async () => {
    const f = mockFetch(() => Response.json({ items: [] }));
    await api.bots.list();
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("/api/bots");
    expect((init!.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("sends JSON bodies", async () => {
    const f = mockFetch(() => Response.json({ ok: true }));
    await api.conversations.answerApproval("c1", { toolCallId: "t1", approved: false, reason: "no" });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("/api/conversations/c1/approvals");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init!.body as string)).toEqual({ toolCallId: "t1", approved: false, reason: "no" });
  });

  it("parses { error: { code, message } } into ApiError", async () => {
    mockFetch(() => Response.json({ error: { code: "turn_in_progress", message: "A bot is already answering." } }, { status: 409 }));
    const err = await api.conversations.get("c1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: "turn_in_progress", message: "A bot is already answering." });
    expect(errorMessage(err)).toBe("A bot is already answering.");
  });

  it("gives a plain sentence for a bare 404 and 401", async () => {
    mockFetch(() => new Response("Not Found", { status: 404 }));
    const nf = (await api.routines.list().catch((e: unknown) => e)) as ApiError;
    expect(nf.isNotFound).toBe(true);
    expect(nf.message).toMatch(/isn't available/);
    mockFetch(() => new Response("", { status: 401 }));
    const ua = (await api.health().catch((e: unknown) => e)) as ApiError;
    expect(ua.isUnauthorized).toBe(true);
    expect(ua.message).toMatch(/Sign in again/);
  });

  it("treats a proxy's 502 as an unreachable server", async () => {
    mockFetch(() => new Response("Bad Gateway", { status: 502 }));
    const err = (await api.bots.list().catch((e: unknown) => e)) as ApiError;
    expect(err).toMatchObject({ status: 502, code: "unavailable" });
    expect(err.message).toMatch(/Couldn't reach/);
  });

  it("reports an unreachable server as a network ApiError", async () => {
    mockFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    const err = (await api.computers.list().catch((e: unknown) => e)) as ApiError;
    expect(err.isNetwork).toBe(true);
    expect(err.message).toMatch(/Could not reach/);
  });

  it("covers every route group in the contract", () => {
    expect(Object.keys(api)).toEqual(
      expect.arrayContaining(["auth", "users", "bots", "computers", "conversations", "coordinator", "health", "hooks", "marketplace", "providers", "routines", "settings", "webhooks"]),
    );
  });
});

describe("credentials", () => {
  afterEach(() => {
    setApiBaseUrl(null);
    setSessionToken(null);
  });

  it("uses the session cookie on the server's own origin and never stores a token", async () => {
    expect(credentialMode()).toBe("cookie");
    rememberSession("tok_from_login");
    expect(getSessionToken()).toBeNull();
    const f = mockFetch(() => Response.json({ items: [] }));
    await api.bots.list();
    const init = f.mock.calls[0]![1]!;
    expect(init.credentials).toBe("include");
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("treats an API address on the same origin as cookie mode", () => {
    setApiBaseUrl(location.origin);
    expect(credentialMode()).toBe("cookie");
  });

  it("uses a stored bearer token for another API address, and omits cookies", async () => {
    setApiBaseUrl("https://botyard.example.com");
    expect(credentialMode()).toBe("bearer");
    rememberSession("tok_abc");
    expect(getSessionToken()).toBe("tok_abc");
    const f = mockFetch(() => Response.json({ items: [] }));
    await api.conversations.checkpoints("c1");
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://botyard.example.com/api/conversations/c1/checkpoints");
    expect(init!.credentials).toBe("omit");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer tok_abc");
    expect(String(url)).not.toContain("tok_abc");
  });

  it("forgets the token when the server address changes", () => {
    setApiBaseUrl("https://a.example.com");
    rememberSession("tok_a");
    setApiBaseUrl("https://b.example.com");
    expect(getSessionToken()).toBeNull();
  });

  it("sends the same credentials on streams (chat, events)", async () => {
    setApiBaseUrl("https://botyard.example.com");
    setSessionToken("tok_s");
    const f = mockFetch(() => new Response("data: {}\n\n"));
    await authedFetch("https://botyard.example.com/api/events", { headers: { Accept: "text/event-stream" } });
    const init = f.mock.calls[0]![1]!;
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer tok_s");
    expect(headers.get("accept")).toBe("text/event-stream");
    expect(init.credentials).toBe("omit");
  });
});

describe("401 handling", () => {
  afterEach(() => setSessionToken(null));

  it("ends the session on a 401 from an authenticated route", async () => {
    setSessionToken("tok_old");
    const reasons: string[] = [];
    const off = onSignedOut((r) => reasons.push(r));
    mockFetch(() => Response.json({ error: { code: "unauthorized", message: "Sign in to continue." } }, { status: 401 }));
    await expect(api.bots.list()).rejects.toMatchObject({ status: 401 });
    off();
    expect(reasons).toEqual(["expired"]);
    expect(getSessionToken()).toBeNull();
  });

  it("ends the session on a 401 from a stream", async () => {
    const reasons: string[] = [];
    const off = onSignedOut((r) => reasons.push(r));
    mockFetch(() => new Response("", { status: 401 }));
    await authedFetch("/api/chat", { method: "POST" });
    off();
    expect(reasons).toEqual(["expired"]);
  });

  it("does not end the session for a wrong password", async () => {
    const reasons: string[] = [];
    const off = onSignedOut((r) => reasons.push(r));
    const f = mockFetch(() => Response.json({ error: { code: "invalid_credentials", message: "That email and password don't match." } }, { status: 401 }));
    await expect(api.auth.login({ email: "a@b.co", password: "x" })).rejects.toMatchObject({ status: 401, message: "That email and password don't match." });
    off();
    expect(reasons).toEqual([]);
    // Same-origin browsers must accept the session cookie the login response sets.
    expect(f.mock.calls[0]![1]!.credentials).toBe("include");
    expect((f.mock.calls[0]![1]!.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("explains a 429 without a body", async () => {
    mockFetch(() => new Response("", { status: 429 }));
    await expect(api.auth.login({ email: "a@b.co", password: "x" })).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/Too many/) });
  });
});

describe("auth, users, compaction routes", () => {
  it("calls each route with the right method and body", async () => {
    const f = mockFetch(() => Response.json({ ok: true }));
    await api.auth.setup({ code: "123456", email: "a@b.co", name: "A", password: "0123456789" });
    await api.auth.exchange({ code: "code_1234", verifier: "v".repeat(43) });
    await api.auth.logout();
    await api.auth.logoutAll();
    await api.conversations.people("c 1");
    await api.auth.me();
    await api.auth.updateMe({ name: "B" });
    await api.users.list();
    await api.users.create({ email: "m@b.co", name: "M", role: "member" });
    await api.users.update("u 1", { role: "admin" });
    await api.users.remove("u1");
    await api.conversations.compact("c1");
    await api.conversations.pin("c1", "m1", true);
    expect(f.mock.calls.map(([url, init]) => `${init!.method} ${String(url)}`)).toEqual([
      "POST /api/auth/setup",
      "POST /api/auth/exchange",
      "POST /api/auth/logout",
      "POST /api/auth/logout-all",
      "GET /api/conversations/c%201/people",
      "GET /api/auth/me",
      "PATCH /api/auth/me",
      "GET /api/users",
      "POST /api/users",
      "PATCH /api/users/u%201",
      "DELETE /api/users/u1",
      "POST /api/conversations/c1/compact",
      "PUT /api/conversations/c1/messages/m1/pin",
    ]);
    expect(JSON.parse(f.mock.calls[1]![1]!.body as string)).toEqual({ code: "code_1234", verifier: "v".repeat(43) });
    expect(JSON.parse(f.mock.calls[12]![1]!.body as string)).toEqual({ pinned: true });
  });

  it("builds the single sign-on start URL with the redirect", () => {
    expect(api.auth.oidcStartUrl("/chats/c1?x=1")).toBe("/api/auth/oidc/start?redirect=%2Fchats%2Fc1%3Fx%3D1");
    expect(api.auth.oidcStartUrl("botyard://auth", "abc_-123")).toBe("/api/auth/oidc/start?redirect=botyard%3A%2F%2Fauth&challenge=abc_-123");
  });

  it("only redirects within the app after sign-in", () => {
    expect(safeRedirect("/chats/c1?x=1")).toBe("/chats/c1?x=1");
    expect(safeRedirect("//evil.example.com")).toBe("/chats");
    expect(safeRedirect("https://evil.example.com")).toBe("/chats");
    expect(safeRedirect("/sign-in")).toBe("/chats");
    expect(safeRedirect(undefined)).toBe("/chats");
  });

  it("refuses redirects that a URL parser would turn into another site", () => {
    for (const value of [
      "/\t/evil.example.com",
      "/\n/evil.example.com",
      "/\r/evil.example.com",
      "/.//evil.example.com",
      "/%2e//evil.example.com",
      "/a/..//evil.example.com",
      "/\\evil.example.com",
      "/./\\evil.example.com",
      "/chats\\..\\..\\/evil.example.com",
      "/\u0000/evil.example.com",
    ]) {
      expect(safeRedirect(value), JSON.stringify(value)).toBe("/chats");
    }
    // Screens that need no session are refused however their path is spelled.
    expect(safeRedirect("/./sign-in")).toBe("/chats");
    expect(safeRedirect("/x/../auth?code=1")).toBe("/chats");
    // Ordinary paths keep their query and hash.
    expect(safeRedirect("/chats?tab=inbox#m1")).toBe("/chats?tab=inbox#m1");
    expect(safeRedirect("/%2F/x")).toBe("/%2F/x");
  });
});
