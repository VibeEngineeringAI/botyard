import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { keys, type User } from "@botyard/core";
import { createSettingsModule } from "../settings/index.ts";
import type { ServerModule } from "../../context.ts";
import { createAuthModule } from "./index.ts";
import { ADMIN, PUBLIC_URL, startAuth, type AuthHarness } from "./test-helpers.ts";

const ISSUER = "https://idp.example";
const CLIENT_ID = "botyard-client";
const CLIENT_SECRET = "client-secret-value";

/** A fake OpenID provider: discovery, JWKS, token and userinfo endpoints, answered in-process. */
async function fakeProvider(now: () => number) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { claims: JWTPayload; nonce: string; challenge: string }>();
  const provider = {
    discovery: {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      userinfo_endpoint: `${ISSUER}/userinfo`,
    } as Record<string, unknown>,
    /** How the next ID token is made, per test. */
    tamper: undefined as undefined | ((claims: JWTPayload, sign: (claims: JWTPayload) => Promise<string>) => Promise<string>),
    userinfo: undefined as undefined | Record<string, unknown>,
    tokenRequests: [] as { body: URLSearchParams; authorization: string | null }[],
    /** The person signing in at the provider. Returns the code the provider would send back. */
    authorize(location: string, claims: JWTPayload) {
      const url = new URL(location);
      expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
      expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("redirect_uri")).toBe(`${PUBLIC_URL}/api/auth/oidc/callback`);
      expect(url.searchParams.get("scope")).toContain("openid");
      const code = `code-${codes.size}-${Math.random().toString(36).slice(2)}`;
      codes.set(code, { claims, nonce: url.searchParams.get("nonce")!, challenge: url.searchParams.get("code_challenge")! });
      return { code, state: url.searchParams.get("state")! };
    },
    sign: (claims: JWTPayload, key = privateKey, kid = "k1", alg = "RS256") =>
      new SignJWT(claims).setProtectedHeader({ alg, kid }).sign(key),
    otherKey: other.privateKey,
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.href === `${ISSUER}/.well-known/openid-configuration`) return json(provider.discovery);
      if (url.href === `${ISSUER}/jwks`) return json({ keys: [jwk] });
      if (url.href === `${ISSUER}/userinfo`) return json(provider.userinfo ?? {});
      if (url.href === `${ISSUER}/token`) {
        const body = new URLSearchParams(String(init?.body));
        provider.tokenRequests.push({ body, authorization: new Headers(init?.headers).get("authorization") });
        const grant = codes.get(body.get("code") ?? "");
        if (!grant) return json({ error: "invalid_grant" }, 400);
        codes.delete(body.get("code")!);
        const { createHash } = await import("node:crypto");
        if (createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url") !== grant.challenge) return json({ error: "invalid_grant" }, 400);
        const seconds = Math.floor(now() / 1000);
        const claims: JWTPayload = { iss: ISSUER, aud: CLIENT_ID, iat: seconds, exp: seconds + 300, nonce: grant.nonce, ...grant.claims };
        const idToken = provider.tamper ? await provider.tamper(claims, (c) => provider.sign(c)) : await provider.sign(claims);
        return json({ id_token: idToken, access_token: "access-token", token_type: "Bearer" });
      }
      return new Response("not found", { status: 404 });
    },
  };
  return provider;
}

const harnesses: AuthHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

async function start(env: Record<string, string> = {}) {
  const clock = { time: 1_760_000_000_000 };
  const provider = await fakeProvider(() => clock.time);
  const h = await startAuth({
    clock,
    env: {
      BOTYARD_OIDC_ISSUER: ISSUER,
      BOTYARD_OIDC_CLIENT_ID: CLIENT_ID,
      BOTYARD_OIDC_CLIENT_SECRET: CLIENT_SECRET,
      BOTYARD_OIDC_NAME: "Pocket ID",
      BOTYARD_OIDC_ADMIN_CLAIM: "groups",
      BOTYARD_OIDC_ADMIN_VALUE: "botyard-admins",
      BOTYARD_ADMIN_EMAILS: "boss@example.org",
      ...env,
    },
    modules: [createSettingsModule(), createAuthModule({ passwordCost: 2 ** 10, fetch: provider.fetch as typeof fetch })],
  });
  harnesses.push(h);
  return { h, provider };
}

const person = (sub: string, email: string, extra: JWTPayload = {}): JWTPayload => ({ sub, email, email_verified: true, name: `Person ${sub}`, ...extra });

/** Runs the browser flow up to the callback and returns the callback's answer. */
async function flow(h: AuthHarness, provider: Awaited<ReturnType<typeof fakeProvider>>, claims: JWTPayload, redirect = "/chats", challenge?: string) {
  const browser = h.client();
  const started = await browser.request("GET", `/api/auth/oidc/start?redirect=${encodeURIComponent(redirect)}${challenge ? `&challenge=${challenge}` : ""}`);
  expect(started.status).toBe(302);
  const { code, state } = provider.authorize(started.headers.get("location")!, claims);
  const callback = await browser.request("GET", `/api/auth/oidc/callback?code=${encodeURIComponent(code)}&state=${state}`);
  return { browser, callback, code, state };
}

const location = (res: { headers: Headers }) => new URL(res.headers.get("location")!);
const authError = (res: { headers: Headers }) => location(res).searchParams.get("authError");

describe("single sign-on", () => {
  it("signs a new person in as a member, with a session cookie and a same-origin redirect", async () => {
    const { h, provider } = await start();
    expect((await h.client().request("GET", "/api/auth/config")).json.oidc).toEqual({ enabled: true, name: "Pocket ID" });
    const { browser, callback } = await flow(h, provider, person("alice", "Alice@Example.org"));
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`${PUBLIC_URL}/chats`);
    const me = (await browser.request("GET", "/api/auth/me")).json;
    expect(me).toMatchObject({ email: "alice@example.org", role: "member", name: "Person alice", hasPassword: false, oidc: { issuer: ISSUER, subject: "alice" } });
    // Client secret went in a Basic header, PKCE verifier in the body.
    const request = provider.tokenRequests.at(-1)!;
    expect(request.authorization).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`);
    expect(request.body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    // Signing in again finds the same account by identity, even with a new email.
    const again = await flow(h, provider, person("alice", "alice.new@example.org"));
    expect((await again.browser.request("GET", "/api/auth/me")).json.id).toBe(me.id);
  });

  it("lets the first admin in by name when only invited people may join, and nobody else", async () => {
    const { h, provider } = await start({ BOTYARD_ADMIN_EMAIL: "", BOTYARD_ADMIN_PASSWORD: "", BOTYARD_OIDC_AUTO_CREATE: "0" });
    const oidc = async () => (await h.client().request("GET", "/api/auth/config")).json;
    expect(await oidc()).toMatchObject({ setupRequired: true, oidc: { namesAdmins: true } });
    const stranger = await flow(h, provider, person("x", "x@example.org", { groups: ["botyard-admins"] }));
    expect(authError(stranger.callback)).toBe("no_account");
    const boss = await flow(h, provider, person("b", "boss@example.org"));
    expect((await boss.browser.request("GET", "/api/auth/me")).json.role).toBe("admin");
    expect(await oidc()).toMatchObject({ setupRequired: false, oidc: { enabled: true, name: "Pocket ID" } });
    expect((await oidc()).oidc).not.toHaveProperty("namesAdmins");
  });

  it("asks for the setup code when no named admin could get in", async () => {
    const invitedOnly = await start({ BOTYARD_ADMIN_EMAIL: "", BOTYARD_ADMIN_PASSWORD: "", BOTYARD_OIDC_AUTO_CREATE: "0", BOTYARD_ADMIN_EMAILS: "" });
    const unmapped = await start({ BOTYARD_ADMIN_EMAIL: "", BOTYARD_ADMIN_PASSWORD: "", BOTYARD_OIDC_ADMIN_CLAIM: "", BOTYARD_OIDC_ADMIN_VALUE: "", BOTYARD_ADMIN_EMAILS: "" });
    for (const { h } of [invitedOnly, unmapped]) expect((await h.client().request("GET", "/api/auth/config")).json).toEqual(expect.objectContaining({ setupRequired: true, oidc: { enabled: true, name: "Pocket ID" } }));
  });

  it("makes admins from the configured claim or email list", async () => {
    const { h, provider } = await start();
    const byGroup = await flow(h, provider, person("g", "g@example.org", { groups: ["staff", "botyard-admins"] }));
    expect((await byGroup.browser.request("GET", "/api/auth/me")).json.role).toBe("admin");
    const byEmail = await flow(h, provider, person("b", "boss@example.org"));
    expect((await byEmail.browser.request("GET", "/api/auth/me")).json.role).toBe("admin");
    const plain = await flow(h, provider, person("p", "p@example.org", { groups: ["staff"] }));
    expect((await plain.browser.request("GET", "/api/auth/me")).json.role).toBe("member");
  });

  it("links an existing account by verified email, never by an unverified one", async () => {
    const { h, provider } = await start();
    const unverified = await flow(h, provider, person("x", ADMIN.email, { email_verified: false }));
    expect(authError(unverified.callback)).toBe("email_unverified");
    const linked = await flow(h, provider, person("admin-sub", ADMIN.email));
    const me = (await linked.browser.request("GET", "/api/auth/me")).json;
    expect(me).toMatchObject({ email: ADMIN.email, role: "admin", hasPassword: true, oidc: { subject: "admin-sub" } });
    // A second identity cannot take over the same account.
    expect(authError((await flow(h, provider, person("intruder", ADMIN.email))).callback)).toBe("account_linked");
  });

  it("reads the email from userinfo when the ID token has none, only for the same subject", async () => {
    const { h, provider } = await start();
    provider.userinfo = { sub: "someone-else", email: "u@example.org", email_verified: true };
    expect(authError((await flow(h, provider, { sub: "u1" })).callback)).toBe("email_missing");
    provider.userinfo = { sub: "u1", email: "u@example.org", email_verified: true };
    const ok = await flow(h, provider, { sub: "u1" });
    expect((await ok.browser.request("GET", "/api/auth/me")).json.email).toBe("u@example.org");
  });

  it("trusts unverified emails only when told to, and refuses unknown people when auto-create is off", async () => {
    const trusted = await start({ BOTYARD_OIDC_TRUST_EMAIL: "1" });
    const ok = await flow(trusted.h, trusted.provider, person("t", "t@example.org", { email_verified: false }));
    expect(ok.callback.headers.get("location")).toBe(`${PUBLIC_URL}/chats`);
    const closed = await start({ BOTYARD_OIDC_AUTO_CREATE: "0" });
    expect(authError((await flow(closed.h, closed.provider, person("n", "n@example.org"))).callback)).toBe("no_account");
    const existing = await flow(closed.h, closed.provider, person("a", ADMIN.email));
    expect(existing.callback.headers.get("location")).toBe(`${PUBLIC_URL}/chats`);
  });

  it("refuses a disabled account", async () => {
    const { h, provider } = await start();
    const admin = await h.login(ADMIN.email, ADMIN.password);
    const user = await h.createUser(admin, { email: "d@example.org" });
    await admin.request("PATCH", `/api/users/${user.id}`, { disabled: true });
    expect(authError((await flow(h, provider, person("d", "d@example.org"))).callback)).toBe("account_disabled");
  });

  describe("rejects ID tokens that", () => {
    const cases: [string, (claims: JWTPayload, sign: (c: JWTPayload) => Promise<string>, provider: Awaited<ReturnType<typeof fakeProvider>>) => Promise<string>, string][] = [
      ["carry the wrong nonce", (c, sign) => sign({ ...c, nonce: "other" }), "token_invalid"],
      ["lack a nonce", (c, sign) => sign({ ...c, nonce: undefined }), "token_invalid"],
      ["are for another audience", (c, sign) => sign({ ...c, aud: "someone-else" }), "token_invalid"],
      ["list us among audiences but were issued to another party", (c, sign) => sign({ ...c, aud: [CLIENT_ID, "other"], azp: "other" }), "token_invalid"],
      ["come from another issuer", (c, sign) => sign({ ...c, iss: "https://evil.example" }), "token_invalid"],
      ["have expired", (c, sign) => sign({ ...c, exp: Number(c.iat) - 120 }), "token_expired"],
      ["have a bad signature", (c, _sign, p) => p.sign(c, p.otherKey), "token_invalid"],
      ["are tampered after signing", async (c, sign) => {
        const [h, , s] = (await sign(c)).split(".");
        return `${h}.${Buffer.from(JSON.stringify({ ...c, sub: "admin-sub" })).toString("base64url")}.${s}`;
      }, "token_invalid"],
      ["use alg none", async (c) => `${Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url")}.${Buffer.from(JSON.stringify(c)).toString("base64url")}.`, "token_invalid"],
      ["are HMAC-signed with the client secret", (c) => new SignJWT(c).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(new TextEncoder().encode(CLIENT_SECRET)), "token_invalid"],
      ["name an unknown key", (c, _sign, p) => p.sign(c, p.otherKey, "k2"), "token_invalid"],
    ];
    for (const [name, tamper, code] of cases) {
      it(name, async () => {
        const { h, provider } = await start();
        provider.tamper = (claims, sign) => tamper(claims, sign, provider);
        const { browser, callback } = await flow(h, provider, person("v", "v@example.org"));
        expect(callback.status).toBe(302);
        expect(authError(callback)).toBe(code);
        expect(browser.cookies.has("botyard_session")).toBe(false);
        expect((await h.docs.query<User>(keys.workspace, { prefix: keys.user("") })).items).toHaveLength(1);
      });
    }
  });

  it("uses each state once and only in the browser that started it", async () => {
    const { h, provider } = await start();
    const { browser, code, state } = await flow(h, provider, person("r", "r@example.org"));
    const replay = await browser.request("GET", `/api/auth/oidc/callback?code=${code}&state=${state}`);
    expect(authError(replay)).toBe("invalid_state");

    // A callback link opened in another browser (login CSRF) does nothing.
    const victim = h.client();
    const attacker = h.client();
    const started = await attacker.request("GET", "/api/auth/oidc/start");
    const grant = provider.authorize(started.headers.get("location")!, person("attacker", "attacker@example.org"));
    const forced = await victim.request("GET", `/api/auth/oidc/callback?code=${grant.code}&state=${grant.state}`);
    expect(authError(forced)).toBe("invalid_state");
    expect(victim.cookies.has("botyard_session")).toBe(false);
    expect(authError(await h.client().request("GET", "/api/auth/oidc/callback?code=x&state=bad"))).toBe("invalid_state");
  });

  it("hands apps a single-use code through an allow-listed deep link, tradable only with its verifier", async () => {
    const { h, provider } = await start();
    const verifier = "v".repeat(20) + "-app-made-this-verifier-at-random";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    // An app deep link without a challenge is refused before anything is stored.
    const bare = await h.client().request("GET", `/api/auth/oidc/start?redirect=${encodeURIComponent("botyard://auth")}`);
    expect(bare.status).toBe(400);
    expect(bare.json.error.code).toBe("challenge_required");

    const { browser, callback } = await flow(h, provider, person("m", "m@example.org"), "botyard://auth", challenge);
    expect(browser.cookies.has("botyard_session")).toBe(false);
    const target = callback.headers.get("location")!;
    expect(target).toMatch(/^botyard:\/\/auth\?code=[A-Za-z0-9_-]{43}$/);
    const code = new URL(target).searchParams.get("code")!;
    const app = h.client({ origin: "app://botyard" });
    expect((await app.request("POST", "/api/auth/exchange", { code })).status).toBe(400);
    const exchanged = await app.request("POST", "/api/auth/exchange", { code, verifier });
    expect(exchanged.status).toBe(200);
    expect(exchanged.json).toMatchObject({ token: expect.any(String), user: { email: "m@example.org", role: "member" } });
    expect((await h.client({ bearer: exchanged.json.token, origin: null }).request("GET", "/api/auth/me")).status).toBe(200);
    const reused = await app.request("POST", "/api/auth/exchange", { code, verifier });
    expect(reused.status).toBe(400);
    expect(reused.json.error.code).toBe("invalid_code");

    // A code sent to someone else's app is useless without the verifier, and a wrong one uses it up.
    const stolen = await flow(h, provider, person("m", "m@example.org"), "botyard://auth", challenge);
    const stolenCode = new URL(stolen.callback.headers.get("location")!).searchParams.get("code")!;
    const wrong = await app.request("POST", "/api/auth/exchange", { code: stolenCode, verifier: "w".repeat(43) });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error.code).toBe("invalid_code");
    expect((await app.request("POST", "/api/auth/exchange", { code: stolenCode, verifier })).status).toBe(400);

    // Codes expire within a minute.
    const late = await flow(h, provider, person("m", "m@example.org"), "botyard://auth", challenge);
    h.clock.time += 61_000;
    expect((await app.request("POST", "/api/auth/exchange", { code: new URL(late.callback.headers.get("location")!).searchParams.get("code"), verifier })).status).toBe(400);
  });

  it("throttles single sign-on starts per client address", async () => {
    const { h } = await start({ BOTYARD_TRUST_PROXY: "1" });
    const from = (address: string) => h.client().request("GET", "/api/auth/oidc/start?redirect=/", undefined, { "x-forwarded-for": address });
    for (let i = 0; i < 30; i++) expect((await from("198.51.100.1")).status).toBe(302);
    const limited = await from("198.51.100.1");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await from("198.51.100.2")).status).toBe(302);
  });

  it("sets the role from the identity provider at every sign-in, keeping the last admin", async () => {
    const { h, provider } = await start();
    const admins = ["staff", "botyard-admins"];
    const signIn = async (groups: string[]) => {
      const { browser } = await flow(h, provider, person("ann", "ann@example.org", { groups }));
      return { browser, me: (await browser.request("GET", "/api/auth/me")).json };
    };
    expect((await signIn(admins)).me.role).toBe("admin");
    // Losing the claim demotes (the local admin is still there), and regaining it promotes.
    expect((await signIn(["staff"])).me.role).toBe("member");
    const ann = await signIn(admins);
    expect(ann.me.role).toBe("admin");

    // Ann makes the local admin a member, so she is the last admin.
    const local = (await ann.browser.request("GET", "/api/users")).json.items.find((u: { email: string }) => u.email === ADMIN.email);
    expect((await ann.browser.request("PATCH", `/api/users/${local.id}`, { role: "member" })).status).toBe(200);
    // The provider no longer names her, but demoting her would leave nobody to manage the workspace.
    expect((await signIn(["staff"])).me.role).toBe("admin");
  });

  it("leaves roles alone when no admin mapping is configured", async () => {
    const { h, provider } = await start({ BOTYARD_OIDC_ADMIN_CLAIM: "", BOTYARD_OIDC_ADMIN_VALUE: "", BOTYARD_ADMIN_EMAILS: "" });
    const first = await flow(h, provider, person("lee", "lee@example.org"));
    const lee = (await first.browser.request("GET", "/api/auth/me")).json;
    expect(lee.role).toBe("member");
    const admin = await h.bearer(ADMIN.email, ADMIN.password);
    expect((await admin.request("PATCH", `/api/users/${lee.id}`, { role: "admin" })).status).toBe(200);
    const again = await flow(h, provider, person("lee", "lee@example.org", { groups: [] }));
    expect((await again.browser.request("GET", "/api/auth/me")).json.role).toBe("admin");
  });

  it("refuses redirects that leave the app", async () => {
    const { h } = await start();
    for (const redirect of [
      "https://evil.example/",
      "//evil.example",
      "/\\evil.example",
      "\\\\evil.example",
      "/\t/evil.example",
      "javascript:alert(1)",
      "botyard://auth/../evil",
      "botyard://auth?next=https://evil.example",
      "botyard://evil",
      "evil://auth",
      `${PUBLIC_URL}.evil.example/`,
      "chats",
    ]) {
      const res = await h.client().request("GET", `/api/auth/oidc/start?redirect=${encodeURIComponent(redirect)}`);
      expect(res.status, redirect).toBe(400);
      expect(res.json.error.code).toBe("invalid_redirect");
    }
    expect((await h.client().request("GET", `/api/auth/oidc/start?redirect=${encodeURIComponent("/chats/abc?x=1")}`)).status).toBe(302);
  });

  it("never sends a browser off the public URL, whatever the path normalizes to", async () => {
    const { h, provider } = await start();
    const home = new URL(PUBLIC_URL).origin;
    // Each value is what the server sees after the query is decoded once.
    const vectors = [
      "/.//evil.example",
      "/%2e//evil.example",
      "/%2E//evil.example",
      "/a/..//evil.example",
      "/a/%2e%2e//evil.example",
      "/././/evil.example",
      "//evil.example",
      "/\\evil.example",
      "/./\\evil.example",
      "/%5Cevil.example",
      "/%5C%5Cevil.example",
      "/%2F/evil.example",
      "/%2F%2Fevil.example",
      "%2F%2Fevil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "/%09/evil.example",
      "/.%2F/evil.example",
    ];
    for (const redirect of vectors) {
      const started = await h.client().request("GET", `/api/auth/oidc/start?redirect=${encodeURIComponent(redirect)}`);
      if (started.status === 400) {
        expect(started.json.error.code, redirect).toBe("invalid_redirect");
        continue;
      }
      // Accepted only as an ordinary path: the callback must land on the public URL.
      const { callback } = await flow(h, provider, person("v", "v@example.org"), redirect);
      expect(callback.status, redirect).toBe(302);
      const landed = location(callback);
      expect(landed.origin, redirect).toBe(home);
      expect(landed.pathname.startsWith("//"), redirect).toBe(false);
    }
    // The dot-segment forms that collapse to `//host` are refused outright.
    for (const redirect of ["/.//evil.example", "/%2e//evil.example", "/a/..//evil.example"]) {
      expect((await h.client().request("GET", `/api/auth/oidc/start?redirect=${encodeURIComponent(redirect)}`)).status, redirect).toBe(400);
    }
  });

  it("refuses a provider whose discovery names a different issuer", async () => {
    const { h, provider } = await start();
    provider.discovery.issuer = "https://evil.example";
    const res = await h.client().request("GET", "/api/auth/oidc/start");
    expect(res.status).toBe(302);
    expect(authError(res)).toBe("provider_misconfigured");
  });

  it("never returns a browser to a trusted web origin other than the public URL", async () => {
    const web = "https://web.example";
    const { h, provider } = await start({ BOTYARD_TRUSTED_ORIGINS: web });
    for (const redirect of [`${web}/chats`, `${web}/`, `${PUBLIC_URL}/chats`]) {
      const res = await h.client().request("GET", `/api/auth/oidc/start?redirect=${encodeURIComponent(redirect)}`);
      expect(res.status, redirect).toBe(400);
      expect(res.json.error.code).toBe("invalid_redirect");
    }
    // A path still lands on the public URL, where the session cookie was set.
    const { browser, callback } = await flow(h, provider, person("w", "w@example.org"));
    expect(callback.headers.get("location")).toBe(`${PUBLIC_URL}/chats`);
    expect((await browser.request("GET", "/api/auth/me")).status).toBe(200);
  });
});

describe("single sign-on deployment warnings", () => {
  async function logsFor(env: Record<string, string>) {
    const logs: string[] = [];
    const provider = await fakeProvider(() => 1_760_000_000_000);
    const spy: ServerModule = {
      name: "log-spy",
      setup(_app, ctx) {
        ctx.log = (_scope, message) => void logs.push(message);
      },
    };
    const h = await startAuth({
      env: { BOTYARD_OIDC_ISSUER: ISSUER, BOTYARD_OIDC_CLIENT_ID: CLIENT_ID, ...env },
      modules: [spy, createSettingsModule(), createAuthModule({ passwordCost: 2 ** 10, fetch: provider.fetch as typeof fetch })],
    });
    harnesses.push(h);
    return logs.filter((line) => /single sign-on/i.test(line));
  }

  it("says nothing when the public URL is set and no other web origin is trusted", async () => {
    expect(await logsFor({ BOTYARD_PUBLIC_URL: PUBLIC_URL })).toEqual([]);
  });

  it("warns when the public URL was left at its default", async () => {
    const [line, ...rest] = await logsFor({});
    expect(rest).toEqual([]);
    expect(line).toContain("BOTYARD_PUBLIC_URL is not set");
    expect(line).toContain(PUBLIC_URL);
  });

  it("warns that pages on other trusted origins cannot finish browser sign-on", async () => {
    const lines = await logsFor({ BOTYARD_PUBLIC_URL: PUBLIC_URL, BOTYARD_TRUSTED_ORIGINS: "http://localhost:5181" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`returns only to ${PUBLIC_URL}`);
    expect(lines[0]).toContain("http://localhost:5181");
  });

  it("does not offer passwords in that warning when they are off", async () => {
    const lines = await logsFor({ BOTYARD_PUBLIC_URL: PUBLIC_URL, BOTYARD_TRUSTED_ORIGINS: "http://localhost:5181", BOTYARD_LOCAL_LOGIN: "0" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("cannot sign in, because passwords are off");
    expect(lines[0]).not.toContain("can sign in with a password");
  });
});

describe("single sign-on when it is off", () => {
  it("answers 404 for single sign-on routes when it is not configured", async () => {
    const h = await startAuth();
    harnesses.push(h);
    expect((await h.client().request("GET", "/api/auth/oidc/start")).status).toBe(404);
  });
});


