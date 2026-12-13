import { afterEach, describe, expect, it } from "vitest";
import { keys, MemoryDocumentStore, type Session, type User } from "@botyard/core";
import { loadAuthSettings } from "../../lib/security.ts";
import { hashPassword, sha256, verifyPassword } from "./passwords.ts";
import { ADMIN, PUBLIC_URL, startAuth, type AuthHarness } from "./test-helpers.ts";

const harnesses: AuthHarness[] = [];
async function start(...args: Parameters<typeof startAuth>) {
  const harness = await startAuth(...args);
  harnesses.push(harness);
  return harness;
}
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

const DAY = 86_400_000;

describe("passwords", () => {
  it("stores scrypt with its parameters and a per-hash salt", async () => {
    const a = await hashPassword("a long password", 2 ** 10);
    const b = await hashPassword("a long password", 2 ** 10);
    expect(a).toMatch(/^scrypt\$N=1024,r=8,p=1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword("a long password", a)).toBe(true);
    expect(await verifyPassword("a long passworD", a)).toBe(false);
    expect(await verifyPassword("x", "scrypt$N=3,r=8,p=1$AAAA$AAAA")).toBe(false);
    expect(await verifyPassword("x", "scrypt$N=1073741824,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).toBe(false);
    expect(await verifyPassword("x", "plain")).toBe(false);
  });
});

describe("first admin", () => {
  it("is created from the environment once, even when two processes start together", async () => {
    const clock = { time: 1_760_000_000_000 };
    const docs = new MemoryDocumentStore({ now: () => clock.time });
    const [a, b] = await Promise.all([start({ docs, clock }), start({ docs, clock })]);
    const users = await docs.query<User>(keys.workspace, { prefix: keys.user("") });
    expect(users.items).toHaveLength(1);
    expect(users.items[0]!.data).toMatchObject({ email: ADMIN.email, role: "admin" });
    expect(JSON.stringify(users.items[0]!.data)).not.toContain(ADMIN.password);
    await a!.login(ADMIN.email, ADMIN.password);
    await b!.login(ADMIN.email, ADMIN.password);
    expect((await a!.client().request("GET", "/api/auth/config")).json).toMatchObject({ setupRequired: false, local: { enabled: true }, oidc: { enabled: false } });
  });

  it("otherwise prints a one-time setup code that creates exactly one admin", async () => {
    const clock = { time: 1_760_000_000_000 };
    const docs = new MemoryDocumentStore({ now: () => clock.time });
    const env = { BOTYARD_ADMIN_EMAIL: "", BOTYARD_ADMIN_PASSWORD: "" };
    const [a, b] = await Promise.all([start({ docs, clock, env }), start({ docs, clock, env })]);
    expect((await a!.client().request("GET", "/api/auth/config")).json.setupRequired).toBe(true);
    const setupDoc = await docs.get(keys.workspace, keys.authSetup);
    expect(JSON.stringify(setupDoc)).not.toContain(a!.setupCodes[0]!);
    const body = (code: string, email: string) => ({ code, email, name: "First", password: "first admin password" });

    expect((await a!.client().request("POST", "/api/auth/setup", body("WRONG-CODE", "x@example.org"))).status).toBe(403);
    // Both processes' codes are valid; two concurrent attempts create one admin.
    const [first, second] = await Promise.all([
      a!.client().request("POST", "/api/auth/setup", body(a!.setupCodes[0]!.toLowerCase(), "one@example.org")),
      b!.client().request("POST", "/api/auth/setup", body(b!.setupCodes[0]!, "two@example.org")),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    expect(winner.json).toMatchObject({ token: expect.any(String), user: { role: "admin", hasPassword: true } });
    expect(winner.json.user).not.toHaveProperty("passwordHash");
    expect((await docs.query(keys.workspace, { prefix: keys.user("") })).items).toHaveLength(1);
    expect((await a!.client().request("POST", "/api/auth/setup", body(a!.setupCodes[0]!, "three@example.org"))).status).toBe(409);
    expect((await a!.client().request("GET", "/api/auth/config")).json.setupRequired).toBe(false);
  });
});

describe("sign-in", () => {
  it("gives the same answer for an unknown email and a wrong password", async () => {
    const h = await start();
    const unknown = await h.client().request("POST", "/api/auth/login", { email: "nobody@example.org", password: "whatever-password" });
    const wrong = await h.client().request("POST", "/api/auth/login", { email: ADMIN.email, password: "whatever-password" });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.json).toEqual(wrong.json);
    // An account with no password (single sign-on only) answers the same.
    const admin = await h.login(ADMIN.email, ADMIN.password);
    await h.createUser(admin, { email: "sso@example.org" });
    expect((await h.client().request("POST", "/api/auth/login", { email: "sso@example.org", password: "whatever-password" })).json).toEqual(wrong.json);
  });

  it("returns a token once, stores only its hash, and sets a hardened cookie", async () => {
    const h = await start();
    const res = await h.client().request("POST", "/api/auth/login", { email: ADMIN.email.toUpperCase(), password: ADMIN.password });
    expect(res.status).toBe(200);
    const { token, user } = res.json;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(user).toMatchObject({ email: ADMIN.email, role: "admin", hasPassword: true });
    const cookie = res.headers.getSetCookie().find((line) => line.startsWith("botyard_session="))!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Secure"); // http public URL
    const stored = await h.docs.get<Session>(keys.sessionPartition(sha256(token)), keys.session);
    expect(stored?.data).toMatchObject({ userId: user.id, method: "password" });
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(await h.docs.get(keys.userSessions(user.id), keys.userSession(sha256(token)))).not.toBeNull();
  });

  it("uses a Secure __Host- cookie behind an https public URL", async () => {
    const settings = loadAuthSettings({ publicUrl: "https://botyard.example", env: {} });
    expect(settings.cookieName).toBe("__Host-botyard_session");
    expect(settings.secureCookies).toBe(true);
  });

  it("throttles per email and per address with a clear 429", async () => {
    const h = await start();
    const client = h.client();
    for (let i = 0; i < 10; i++) {
      expect((await client.request("POST", "/api/auth/login", { email: ADMIN.email, password: `wrong-${i}-password` })).status).toBe(401);
    }
    const blocked = await client.request("POST", "/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    expect(blocked.status).toBe(429);
    expect(blocked.json.error.code).toBe("too_many_attempts");
    expect(blocked.json.error.message).toMatch(/Try again in \d+ minutes?/);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    // A different email from the same (unknown) address still works until the address limit.
    expect((await client.request("POST", "/api/auth/login", { email: "other@example.org", password: "nope-nope-nope" })).status).toBe(401);
    h.clock.time += 16 * 60_000;
    expect((await client.request("POST", "/api/auth/login", { email: ADMIN.email, password: ADMIN.password })).status).toBe(200);
  });

  it("counts parallel guesses before checking them", async () => {
    const h = await start();
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => h.client().request("POST", "/api/auth/login", { email: ADMIN.email, password: `guess-${i}-password` })),
    );
    expect(results.filter((r) => r.status === 401)).toHaveLength(10);
    expect(results.filter((r) => r.status === 429)).toHaveLength(15);
  });

  it("refuses local sign-in when BOTYARD_LOCAL_LOGIN=0 and single sign-on is configured", async () => {
    const h = await start({ env: { BOTYARD_LOCAL_LOGIN: "0", BOTYARD_OIDC_ISSUER: "https://idp.example", BOTYARD_OIDC_CLIENT_ID: "botyard" } });
    const res = await h.client().request("POST", "/api/auth/login", ADMIN);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("local_login_disabled");
    expect((await h.client().request("GET", "/api/auth/config")).json).toMatchObject({ local: { enabled: false }, oidc: { enabled: true } });
    // Without single sign-on the flag is ignored, so nobody is locked out.
    const plain = await start({ env: { BOTYARD_LOCAL_LOGIN: "0" } });
    expect((await plain.client().request("POST", "/api/auth/login", ADMIN)).status).toBe(200);
  });
});

describe("sessions", () => {
  it("slides the expiry on use, caps it at the absolute lifetime and then signs out", async () => {
    const h = await start({ env: { BOTYARD_SESSION_IDLE_HOURS: "24", BOTYARD_SESSION_MAX_HOURS: "72" } });
    const browser = await h.login(ADMIN.email, ADMIN.password);
    const token = browser.cookies.get("botyard_session")!;
    const session = async () => (await h.docs.get<Session>(keys.sessionPartition(sha256(token)), keys.session))?.data;
    const created = (await session())!;
    expect(created.expiresAt).toBe(h.clock.time + DAY);
    expect(created.absoluteExpiresAt).toBe(h.clock.time + 3 * DAY);

    h.clock.time += 20 * 3_600_000;
    const renewed = await browser.request("GET", "/api/auth/me");
    expect(renewed.status).toBe(200);
    expect(renewed.headers.getSetCookie().some((line) => line.startsWith("botyard_session="))).toBe(true);
    expect((await session())!.expiresAt).toBe(h.clock.time + DAY);
    // A request soon after does not write again.
    h.clock.time += 60_000;
    expect((await browser.request("GET", "/api/auth/me")).headers.getSetCookie()).toEqual([]);

    // Idle for longer than a day: gone.
    h.clock.time += DAY + 1;
    const idle = await browser.request("GET", "/api/auth/me");
    expect(idle.status).toBe(401);
    expect(idle.json.error.message).toBe("Your session has ended. Sign in again.");

    // Active every 20 hours: still ends at the absolute lifetime.
    const active = await h.login(ADMIN.email, ADMIN.password);
    for (let hours = 20; hours < 72; hours += 20) {
      h.clock.time += 20 * 3_600_000;
      expect((await active.request("GET", "/api/auth/me")).status).toBe(200);
    }
    h.clock.time += 13 * 3_600_000;
    expect((await active.request("GET", "/api/auth/me")).status).toBe(401);
  });

  it("logout deletes the session", async () => {
    const h = await start();
    const app = await h.bearer(ADMIN.email, ADMIN.password);
    expect((await app.request("POST", "/api/auth/logout")).status).toBe(200);
    expect((await app.request("GET", "/api/auth/me")).status).toBe(401);
    expect((await h.docs.query(keys.userSessions((await h.docs.query<User>(keys.workspace, { prefix: keys.user("") })).items[0]!.data.id))).items).toEqual([]);
  });

  it("accepts the service token as a bearer and never a token in the query string", async () => {
    const h = await start({ apiToken: "service-token-0123456789" });
    const service = h.client({ bearer: "service-token-0123456789", origin: null });
    expect((await service.request("GET", "/api/auth/me")).json).toMatchObject({ id: "service", role: "admin" });
    expect((await service.request("GET", "/api/users")).status).toBe(200);
    expect((await h.client().request("GET", "/api/users?token=service-token-0123456789")).status).toBe(401);
    expect((await h.client({ bearer: "service-token-0123456788", origin: null }).request("GET", "/api/users")).status).toBe(401);
    const app = await h.bearer(ADMIN.email, ADMIN.password);
    expect((await h.client().request("GET", `/api/auth/me?token=${app.bearer}`)).status).toBe(401);
    expect((await h.client().request("GET", "/api/auth/me", undefined, { authorization: `Basic ${app.bearer}` })).status).toBe(401);
  });

  it("a bad bearer is not rescued by a good cookie", async () => {
    const h = await start();
    const browser = await h.login(ADMIN.email, ADMIN.password);
    expect((await browser.request("GET", "/api/auth/me", undefined, { authorization: "Bearer nope" })).status).toBe(401);
  });
});

describe("CSRF and CORS", () => {
  it("requires our own origin for cookie-authenticated changes", async () => {
    const h = await start();
    const browser = await h.login(ADMIN.email, ADMIN.password);
    const patch = (headers: Record<string, string>) => browser.request("PATCH", "/api/auth/me", { name: "Renamed" }, headers);
    expect((await patch({ origin: "https://evil.example" })).json.error.code).toBe("csrf_failed");
    expect((await patch({ origin: "http://botyard.test.evil.example" })).status).toBe(403);
    expect((await patch({ origin: "null" })).status).toBe(403);
    // A native app's origin is fine for bearer requests, not for cookie ones.
    expect((await patch({ origin: "app://botyard" })).status).toBe(403);
    expect((await patch({ origin: "", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await patch({ origin: PUBLIC_URL })).status).toBe(200);
    // No Origin header: only the browser's own same-origin statement counts.
    const bare = await h.app.request("/api/auth/me", {
      method: "PATCH",
      headers: { cookie: `botyard_session=${browser.cookies.get("botyard_session")}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(bare.status).toBe(403);
    const sameOrigin = await h.app.request("/api/auth/me", {
      method: "PATCH",
      headers: { cookie: `botyard_session=${browser.cookies.get("botyard_session")}`, "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ name: "y" }),
    });
    expect(sameOrigin.status).toBe(200);
    // Reads are not state-changing.
    expect((await browser.request("GET", "/api/auth/me", undefined, { origin: "https://evil.example" })).status).toBe(200);
    // Bearer requests are exempt.
    const app = await h.bearer(ADMIN.email, ADMIN.password);
    expect((await app.request("PATCH", "/api/auth/me", { name: "z" }, { origin: "https://evil.example" })).status).toBe(200);
  });

  it("accepts the browser's same-origin statement behind the Vite proxy", async () => {
    const h = await start();
    const browser = await h.login(ADMIN.email, ADMIN.password);
    const res = await browser.request("PATCH", "/api/auth/me", { name: "Proxied" }, { origin: "http://localhost:5181", "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(200);
    expect((await browser.request("PATCH", "/api/auth/me", { name: "Sibling" }, { origin: "http://localhost:5181", "sec-fetch-site": "same-site" })).status).toBe(403);
  });

  it("honours BOTYARD_TRUSTED_ORIGINS", async () => {
    const h = await start({ env: { BOTYARD_TRUSTED_ORIGINS: "http://localhost:5181" } });
    const browser = await h.login(ADMIN.email, ADMIN.password);
    expect((await browser.request("PATCH", "/api/auth/me", { name: "Dev" }, { origin: "http://localhost:5181" })).status).toBe(200);
  });

  it("refuses sign-in posted from an unknown website", async () => {
    const h = await start();
    const res = await h.client({ origin: "https://evil.example" }).request("POST", "/api/auth/login", ADMIN);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("forbidden_origin");
    expect((await h.client({ origin: "capacitor://localhost" }).request("POST", "/api/auth/login", ADMIN)).status).toBe(200);
  });

  it("says which address was refused and how to accept it", async () => {
    const h = await start();
    const res = await h.client({ origin: "http://192.168.1.20:8787" }).request("POST", "/api/auth/login", ADMIN);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("forbidden_origin");
    expect(res.json.error.details).toEqual({ origin: "http://192.168.1.20:8787", publicUrl: PUBLIC_URL });
    expect(res.json.error.message).toContain("BOTYARD_PUBLIC_URL=http://192.168.1.20:8787");
    expect(res.json.error.message).toContain("BOTYARD_TRUSTED_ORIGINS");
    expect(res.json.error.message).toContain(PUBLIC_URL);
    // Setup is refused the same way.
    const setup = await h.client({ origin: "http://192.168.1.20:8787" }).request("POST", "/api/auth/setup", { code: "x", email: "a@example.org", name: "A", password: "long enough pw" });
    expect(setup.status).toBe(403);
    expect(setup.json.error.details.origin).toBe("http://192.168.1.20:8787");
  });

  it("does not echo an odd Origin header", async () => {
    const h = await start();
    for (const origin of ["null", "file://", "http://a.example/path", `https://${"a".repeat(400)}.example`]) {
      const res = await h.client({ origin }).request("POST", "/api/auth/login", ADMIN);
      expect(res.status).toBe(403);
      expect(res.json.error.details).toEqual({ origin: null, publicUrl: PUBLIC_URL });
      expect(res.json.error.message).not.toContain(origin);
    }
    const crossSite = await h.client({ origin: null }).request("POST", "/api/auth/login", ADMIN, { "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);
    expect(crossSite.json.error.details.origin).toBeNull();
  });

  it("tells a page whether its own address may sign in, without listing the trusted origins", async () => {
    const h = await start({ env: { BOTYARD_TRUSTED_ORIGINS: "http://localhost:5181" } });
    const configFor = async (origin?: string) =>
      (await h.client().request("GET", origin === undefined ? "/api/auth/config" : `/api/auth/config?origin=${encodeURIComponent(origin)}`)).json;
    const bare = await configFor();
    expect(bare.origins).toEqual({ publicUrl: PUBLIC_URL });
    expect(JSON.stringify(bare)).not.toContain("5181");
    expect((await configFor("http://localhost:5181")).origins).toEqual({ publicUrl: PUBLIC_URL, pageAccepted: true });
    expect((await configFor(PUBLIC_URL)).origins.pageAccepted).toBe(true);
    expect((await configFor("http://192.168.1.20:8787")).origins.pageAccepted).toBe(false);
    // Not a plain web origin: no answer rather than a guess.
    for (const odd of ["null", "http://a.example/path", "capacitor://localhost", ""]) expect((await configFor(odd)).origins.pageAccepted).toBeUndefined();
    // The answer matches the check itself.
    expect((await h.client({ origin: "http://localhost:5181" }).request("POST", "/api/auth/login", ADMIN)).status).toBe(200);
    expect((await h.client({ origin: "http://192.168.1.20:8787" }).request("POST", "/api/auth/login", ADMIN)).status).toBe(403);
  });

  it("allows credentials only for trusted origins and bearer CORS for app origins", async () => {
    const h = await start();
    const preflight = (origin: string) =>
      h.app.request("/api/bots", { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization" } });
    const evil = await preflight("https://evil.example");
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const own = await preflight(PUBLIC_URL);
    expect(own.headers.get("access-control-allow-origin")).toBe(PUBLIC_URL);
    expect(own.headers.get("access-control-allow-credentials")).toBe("true");
    for (const origin of ["app://botyard", "capacitor://localhost", "https://localhost"]) {
      const app = await preflight(origin);
      expect(app.headers.get("access-control-allow-origin")).toBe(origin);
      expect(app.headers.get("access-control-allow-credentials")).toBeNull();
      expect(app.headers.get("access-control-allow-headers")).toContain("authorization");
    }
    const simple = await h.app.request("/api/health", { headers: { origin: "https://evil.example" } });
    expect(simple.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("accounts", () => {
  it("lets people change their name and password; a new password signs out other devices", async () => {
    const h = await start();
    const admin = await h.login(ADMIN.email, ADMIN.password);
    await h.createUser(admin, { email: "m@example.org", password: "member password 1" });
    const laptop = await h.login("m@example.org", "member password 1");
    const phone = await h.bearer("m@example.org", "member password 1");
    expect((await laptop.request("PATCH", "/api/auth/me", { newPassword: "member password 2", currentPassword: "wrong" })).status).toBe(403);
    expect((await laptop.request("PATCH", "/api/auth/me", { newPassword: "member password 2" })).status).toBe(403);
    const changed = await laptop.request("PATCH", "/api/auth/me", { name: "Mem", newPassword: "member password 2", currentPassword: "member password 1" });
    expect(changed.status).toBe(200);
    expect(changed.json).toMatchObject({ name: "Mem", hasPassword: true });
    expect(changed.json).not.toHaveProperty("passwordHash");
    expect((await laptop.request("GET", "/api/auth/me")).status).toBe(200);
    expect((await phone.request("GET", "/api/auth/me")).status).toBe(401);
    await expect(h.login("m@example.org", "member password 1")).rejects.toThrow();
    await h.login("m@example.org", "member password 2");
  });

  it("enforces unique emails, also under concurrent creation", async () => {
    const h = await start();
    const admin = await h.login(ADMIN.email, ADMIN.password);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => admin.request("POST", "/api/users", { email: "Same@Example.org", name: "Same", role: "member" })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
    expect((await admin.request("POST", "/api/users", { email: ADMIN.email, name: "Dup", role: "member" })).json.error.code).toBe("email_taken");
  });

  it("guards the last admin and self-deletion", async () => {
    const h = await start();
    const admin = await h.login(ADMIN.email, ADMIN.password);
    const me = (await admin.request("GET", "/api/auth/me")).json;
    expect((await admin.request("PATCH", `/api/users/${me.id}`, { role: "member" })).json.error.code).toBe("last_admin");
    expect((await admin.request("PATCH", `/api/users/${me.id}`, { disabled: true })).status).toBe(409);
    expect((await admin.request("DELETE", `/api/users/${me.id}`)).json.error.code).toBe("cannot_delete_self");

    // Two admins demoting each other at the same time cannot leave the workspace without one.
    const other = await h.createUser(admin, { email: "second@example.org", role: "admin", password: "second admin password" });
    const second = await h.login("second@example.org", "second admin password");
    const [a, b] = await Promise.all([
      admin.request("PATCH", `/api/users/${other.id}`, { role: "member" }),
      second.request("PATCH", `/api/users/${me.id}`, { role: "member" }),
    ]);
    expect([a.status, b.status].filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
    const users = (await h.docs.query<User>(keys.workspace, { prefix: keys.user("") })).items.map((d) => d.data);
    expect(users.filter((u) => u.role === "admin" && !u.disabled)).toHaveLength(1);
  });

  it("tells the cleanup hooks whether a person was disabled or deleted, so only a deletion destroys what was theirs", async () => {
    const h = await start();
    const admin = await h.login(ADMIN.email, ADMIN.password);
    const user = await h.createUser(admin, { email: "u@example.org", password: "user password 1" });
    const seen: [string, string | undefined][] = [];
    h.ctx.userDeletedHooks.push(async () => {
      throw new Error("one module's cleanup failed");
    });
    h.ctx.userDeletedHooks.push(async (userId, reason) => void seen.push([userId, reason]));

    expect((await admin.request("PATCH", `/api/users/${user.id}`, { disabled: true })).status).toBe(200);
    expect(seen).toEqual([[user.id, "disabling"]]);
    // Enabling again, or changing something else, runs no cleanup.
    expect((await admin.request("PATCH", `/api/users/${user.id}`, { disabled: false })).status).toBe(200);
    expect((await admin.request("PATCH", `/api/users/${user.id}`, { name: "Renamed" })).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect((await admin.request("DELETE", `/api/users/${user.id}`)).status).toBe(200);
    expect(seen).toEqual([[user.id, "disabling"], [user.id, "deleting"]]);
  });

  it("ends a user's sessions when they are disabled, demoted, given a new password or deleted", async () => {
    const h = await start();
    const admin = await h.login(ADMIN.email, ADMIN.password);
    const user = await h.createUser(admin, { email: "u@example.org", role: "admin", password: "user password 1" });
    for (const patch of [{ role: "member" }, { password: "user password 2" }, { disabled: true }]) {
      const current = patch.password ? "user password 1" : patch.role ? "user password 1" : "user password 2";
      const session = await h.bearer("u@example.org", current);
      expect((await admin.request("PATCH", `/api/users/${user.id}`, patch)).status).toBe(200);
      expect((await session.request("GET", "/api/auth/me")).status).toBe(401);
    }
    expect((await h.client().request("POST", "/api/auth/login", { email: "u@example.org", password: "user password 2" })).json.error.code).toBe("account_disabled");
    await admin.request("PATCH", `/api/users/${user.id}`, { disabled: false });
    const session = await h.bearer("u@example.org", "user password 2");
    expect((await admin.request("DELETE", `/api/users/${user.id}`)).status).toBe(200);
    expect((await session.request("GET", "/api/auth/me")).status).toBe(401);
    expect((await admin.request("GET", "/api/users")).json.items.map((u: User) => u.email)).toEqual([ADMIN.email]);
    // The email can be used again.
    await h.createUser(admin, { email: "u@example.org" });
  });

  it("keeps user management and settings away from members", async () => {
    const h = await start();
    const admin = await h.login(ADMIN.email, ADMIN.password);
    await h.createUser(admin, { email: "m@example.org", password: "member password 1" });
    const member = await h.login("m@example.org", "member password 1");
    for (const [method, path] of [["GET", "/api/users"], ["POST", "/api/users"], ["PATCH", "/api/users/x"], ["DELETE", "/api/users/x"], ["GET", "/api/settings"]]) {
      const res = await member.request(method!, path!, method === "GET" || method === "DELETE" ? undefined : {});
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json.error.code).toBe("forbidden");
    }
    expect((await member.request("GET", "/api/auth/me")).json).toMatchObject({ role: "member" });
  });
});

describe("health", () => {
  it("reveals storage drivers and modules to admins only", async () => {
    const h = await start();
    expect((await h.client().request("GET", "/api/health")).json).toEqual({ ok: true, version: expect.any(String) });
    const admin = await h.login(ADMIN.email, ADMIN.password);
    await h.createUser(admin, { email: "m@example.org", password: "member password 1" });
    const member = await h.login("m@example.org", "member password 1");
    expect(Object.keys((await member.request("GET", "/api/health")).json).sort()).toEqual(["ok", "version"]);
    expect((await admin.request("GET", "/api/health")).json).toMatchObject({ storage: { documents: "memory" }, modules: expect.arrayContaining(["auth"]) });
    // An expired cookie does not break the public route.
    h.clock.time += 31 * DAY;
    expect((await admin.request("GET", "/api/health")).status).toBe(200);
  });
});

describe("sign-in hardening", () => {
  const from = (address: string) => ({ "x-forwarded-for": address });
  const attempt = (h: AuthHarness, address: string, password: string, email = ADMIN.email) =>
    h.client().request("POST", "/api/auth/login", { email, password }, from(address));

  it("locks only the address that keeps failing, never the account's owner elsewhere", async () => {
    const h = await start({ env: { BOTYARD_TRUST_PROXY: "1" } });
    for (let i = 0; i < 10; i++) expect((await attempt(h, "203.0.113.66", `wrong-${i}-password`)).status).toBe(401);
    const locked = await attempt(h, "203.0.113.66", ADMIN.password);
    expect(locked.status).toBe(429);
    expect(locked.json.error.message).toMatch(/Try again in \d+ minutes?/);
    // The owner, from their own address, signs in while the attacker is locked out.
    expect((await attempt(h, "198.51.100.10", ADMIN.password)).status).toBe(200);
    for (let i = 0; i < 20; i++) await attempt(h, "203.0.113.66", `more-${i}-guesses`);
    expect((await attempt(h, "198.51.100.10", ADMIN.password)).status).toBe(200);
  });

  it("slows addresses that keep failing on an account under a distributed attack, but not a fresh one", async () => {
    const h = await start({ env: { BOTYARD_TRUST_PROXY: "1" } });
    // 50 attempts from 10 addresses: the account's ceiling is reached; no address is locked yet (5 each).
    for (let i = 0; i < 50; i++) expect((await attempt(h, `203.0.113.${i % 10}`, `guess-${i}-password`)).status).toBe(401);
    // A failing address gets one more attempt this minute, then has to wait.
    expect((await attempt(h, "203.0.113.1", "guess-a-password")).status).toBe(401);
    const slowed = await attempt(h, "203.0.113.1", "guess-b-password");
    expect(slowed.status).toBe(429);
    expect(slowed.json.error.message).toMatch(/Try again in \d+ seconds?/);
    expect(Number(slowed.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    // The owner from an address that has not been failing gets straight in, even now.
    expect((await attempt(h, "198.51.100.10", ADMIN.password)).status).toBe(200);
    // After the cool-off the failing address may try again.
    h.clock.time += 60_000;
    expect((await attempt(h, "203.0.113.1", "guess-c-password")).status).toBe(401);
  });

  it("hashes with N = 2^17 by default and upgrades weaker hashes at the next sign-in", async () => {
    const { DEFAULT_COST } = await import("./passwords.ts");
    expect(DEFAULT_COST).toBe(2 ** 17);
    expect(await hashPassword("pw", DEFAULT_COST)).toMatch(/^scrypt\$N=131072,r=8,p=1\$/);
    const { createAuthModule } = await import("./index.ts");
    const h = await start({ modules: [createAuthModule({ passwordCost: 2 ** 12 })] });
    const user = (await h.docs.query<User>(keys.workspace, { prefix: keys.user("") })).items[0]!;
    await h.docs.put(user.pk, user.sk, { ...user.data, passwordHash: await hashPassword(ADMIN.password, 2 ** 10) });
    expect((await h.client().request("POST", "/api/auth/login", ADMIN)).status).toBe(200);
    const upgraded = (await h.docs.get<User>(user.pk, user.sk))!.data.passwordHash!;
    expect(upgraded).toMatch(/^scrypt\$N=4096,r=8,p=1\$/);
    expect(await verifyPassword(ADMIN.password, upgraded)).toBe(true);
    expect((await h.client().request("POST", "/api/auth/login", ADMIN)).status).toBe(200);
    expect((await h.docs.get<User>(user.pk, user.sk))!.data.passwordHash).toBe(upgraded);
  });

  it("computes at most two hashes at once, leaving libuv threads for file reads and DNS", async () => {
    const { configureHashing, hashesRunning, DEFAULT_CONCURRENT_HASHES } = await import("./passwords.ts");
    configureHashing({});
    let peak = 0;
    const watch = setInterval(() => { peak = Math.max(peak, hashesRunning()); }, 1);
    const hashes = await Promise.all(Array.from({ length: 12 }, (_, i) => hashPassword(`password ${i}`, 2 ** 14)));
    clearInterval(watch);
    expect(hashes).toHaveLength(12);
    expect(DEFAULT_CONCURRENT_HASHES).toBe(2);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(2);
    expect(hashesRunning()).toBe(0);
    expect(() => configureHashing({ BOTYARD_PASSWORD_HASH_CONCURRENCY: "0" })).toThrow(/whole number from 1 to 64/);
    configureHashing({ BOTYARD_PASSWORD_HASH_CONCURRENCY: "1" });
    peak = 0;
    const one = setInterval(() => { peak = Math.max(peak, hashesRunning()); }, 1);
    await Promise.all(Array.from({ length: 4 }, (_, i) => hashPassword(`password ${i}`, 2 ** 14)));
    clearInterval(one);
    configureHashing({});
    expect(peak).toBe(1);
  });

  it("ends every session of the caller with logout-all", async () => {
    const h = await start();
    const laptop = await h.login(ADMIN.email, ADMIN.password);
    const phone = await h.bearer(ADMIN.email, ADMIN.password);
    const other = await h.createUser(laptop, { email: "o@example.org", password: "other password 1" });
    const bystander = await h.bearer("o@example.org", "other password 1");
    const res = await phone.request("POST", "/api/auth/logout-all");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect((await phone.request("GET", "/api/auth/me")).status).toBe(401);
    expect((await laptop.request("GET", "/api/auth/me")).status).toBe(401);
    expect((await bystander.request("GET", "/api/auth/me")).json.id).toBe(other.id);
    expect((await h.client({ origin: null }).request("POST", "/api/auth/logout-all")).status).toBe(401);
  });

  it("does not accept sign-in from http://localhost unless it is the public URL", async () => {
    const h = await start();
    const res = await h.client({ origin: "http://localhost" }).request("POST", "/api/auth/login", ADMIN);
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("forbidden_origin");
    expect(loadAuthSettings({ publicUrl: "http://localhost", env: {} }).trustedOrigins.has("http://localhost")).toBe(true);
    expect(loadAuthSettings({ publicUrl: "http://localhost", env: {} }).appOrigins.has("http://localhost")).toBe(false);
    // The Vite dev server's origin must be listed for sign-in; its same-origin statement is not enough here.
    const dev = await h.client({ origin: "http://localhost:5181" }).request("POST", "/api/auth/login", ADMIN, { "sec-fetch-site": "same-origin" });
    expect(dev.status).toBe(403);
  });
});

describe("account preferences", () => {
  it("has no time format until one is chosen, then keeps it across reads and other changes", async () => {
    const h = await start();
    const browser = await h.login(ADMIN.email, ADMIN.password);
    const patch = (body: unknown) => browser.request("PATCH", "/api/auth/me", body, { origin: PUBLIC_URL });
    // Absent means the default (12-hour); existing accounts need no migration.
    expect((await browser.request("GET", "/api/auth/me")).json.preferences).toBeUndefined();

    const saved = await patch({ preferences: { timeFormat: "24h" } });
    expect(saved.status).toBe(200);
    expect(saved.json.preferences).toEqual({ timeFormat: "24h" });
    expect((await browser.request("GET", "/api/auth/me")).json.preferences).toEqual({ timeFormat: "24h" });

    // A patch without preferences leaves them alone.
    expect((await patch({ name: "Renamed" })).json.preferences).toEqual({ timeFormat: "24h" });
    expect((await patch({ preferences: { timeFormat: "12h" } })).json.preferences).toEqual({ timeFormat: "12h" });

    const bad = await patch({ preferences: { timeFormat: "military" } });
    expect(bad.status).toBe(400);
    expect((await browser.request("GET", "/api/auth/me")).json.preferences).toEqual({ timeFormat: "12h" });
  });
});
