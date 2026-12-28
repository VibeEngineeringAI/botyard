import type { Context } from "hono";
import { z } from "zod";
import {
  AccountPatch,
  ConditionFailedError,
  ExchangeInput,
  LoginInput,
  newId,
  SetupInput,
  UserInput,
  UserPatch,
  keys,
  type AuthConfig,
  type LoginResult,
  type PublicUser,
  type Session,
  type TransactOp,
  type User,
  type UserPicture,
} from "@botyard/core";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { requireAdmin, sessionIdOf, viewerOf } from "../../lib/auth.ts";
import { readJson, update } from "../../lib/http.ts";
import { clearCookie, cookieValue, sessionCookie } from "../../lib/cookies.ts";
import { clientBucket, loadAuthSettings, ssoAdmitsAdmins, ssoNamesAdmins, webOriginAccepted, type AuthSettings } from "../../lib/security.ts";
import { createOidc, OidcError, type Identity, type Oidc } from "./oidc.ts";
import { createHash } from "node:crypto";
import { readPicture } from "./pictures.ts";
import { setupBanner, setupLinks } from "./setup-banner.ts";
import { configureHashing, DEFAULT_COST, hashPassword, needsRehash, randomToken, secretEquals, sha256, verifyPassword } from "./passwords.ts";
import { createSessionStore, type SessionStore } from "./sessions.ts";
import { countAttempt, countPasswordAttempt, resetPasswordAttempts } from "./throttle.ts";
import {
  anyUserExists,
  changeUsers,
  createUserOps,
  emailKey,
  enabledAdmins,
  findByEmail,
  findByOidc,
  getUser,
  listUsers,
  normalizeEmail,
  oidcKey,
  publicUser,
} from "./users.ts";

export interface AuthOptions {
  /** scrypt cost (N). Tests lower it; production uses the default. */
  passwordCost?: number;
  /** Replaces global fetch for the identity provider (tests). */
  fetch?: typeof fetch;
  /** Receives the one-time setup code as well as the log (tests, where logging is off). */
  onSetupCode?: (code: string) => void;
}

const SETUP_ADDRESS_LIMIT = 20;
/** Single sign-on starts per client address per 15 minutes. Each start stores a short-lived record. */
const OIDC_START_ADDRESS_LIMIT = 30;
const STATE_TTL_MS = 10 * 60_000;
const EXCHANGE_TTL_MS = 60_000;
const SETUP_CODES_KEPT = 5;

type SetupDoc = { state: "pending"; codes: { hash: string; createdAt: number }[] } | { state: "done" };
type StateDoc = { nonce: string; verifier: string; browser: string; redirect: Redirect; challenge?: string };
/** `challenge`: base64url SHA-256 of the verifier the app must show to trade the code. */
type ExchangeDoc = { userId: string; challenge: string };
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
type Redirect = { kind: "path" | "app"; value: string };

const generic = () => new HttpError(401, "invalid_credentials", "The email or password is wrong.");

const SERVICE_USER: PublicUser = {
  id: "service",
  email: "service@localhost",
  name: "Service",
  role: "admin",
  disabled: false,
  hasPassword: false,
  createdAt: 0,
  updatedAt: 0,
};

/** One-time setup codes: 20 characters from an alphabet without look-alikes, ~100 bits. */
function setupCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = [...bytes].map((byte) => alphabet[byte % alphabet.length]);
  return [0, 5, 10, 15].map((i) => chars.slice(i, i + 5).join("")).join("-");
}
const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Browser single sign-on always ends on BOTYARD_PUBLIC_URL: the provider calls
 * back there, the session cookie is set there, and the visitor lands on a page
 * there. A web client served from any other address (a separate web host, or
 * the Vite dev server while the public URL names the API) never gets that
 * session, so say so at startup instead of letting the first sign-in find out.
 */
function warnAboutBrowserReturn(ctx: AppContext, settings: AuthSettings): void {
  if (ctx.config.env.BOTYARD_PUBLIC_URL === undefined) {
    ctx.log(
      "auth",
      `BOTYARD_PUBLIC_URL is not set, so single sign-on in a browser returns to ${settings.publicOrigin}. ` +
        "Set it to the address people open Botyard at, and register <that address>/api/auth/oidc/callback at the provider.",
    );
  }
  const others = [...settings.trustedOrigins].filter((origin) => origin !== settings.publicOrigin);
  if (others.length) {
    ctx.log(
      "auth",
      `Single sign-on in a browser returns only to ${settings.publicOrigin}. Pages opened from ${others.join(", ")} ` +
        (settings.localLogin ? "can sign in with a password, or " : "cannot sign in, because passwords are off; ") +
        "open Botyard at the public address to use single sign-on. The desktop and mobile apps are not affected.",
    );
  }
}

export function createAuthModule(options: AuthOptions = {}): ServerModule {
  return {
    name: "auth",
    async setup(app, ctx) {
      const settings = loadAuthSettings(ctx.config);
      const cost = options.passwordCost ?? DEFAULT_COST;
      configureHashing(ctx.config.env);
      const sessions = createSessionStore(ctx, settings);
      ctx.services.auth = sessions;
      const oidc = settings.oidc ? createOidc(settings.oidc, ctx.now, options.fetch) : undefined;
      // Verified against when the email is unknown, so an unknown email costs as long as a wrong password.
      const dummyHash = await hashPassword(randomToken(), cost);
      const callbackUrl = `${ctx.config.publicUrl}/api/auth/oidc/callback`;

      if (ctx.config.env.BOTYARD_LOCAL_LOGIN === "0" && !settings.oidc) {
        ctx.log("auth", "BOTYARD_LOCAL_LOGIN=0 is ignored because single sign-on is not configured.");
      }
      if (settings.oidc) warnAboutBrowserReturn(ctx, settings);
      await ensureFirstAdmin(ctx, settings, cost, options.onSetupCode);

      async function signIn(c: Context, user: User, method: Session["method"]): Promise<LoginResult> {
        const signedIn = (await update<User>(ctx.docs, keys.workspace, keys.user(user.id), (current) =>
          current ? { ...current, lastLoginAt: ctx.now() } : null,
        )) ?? user;
        let created;
        try {
          created = await sessions.create(signedIn, method, c.req.header("user-agent"));
        } catch (error) {
          if (error instanceof ConditionFailedError) throw new HttpError(409, "account_changed", "Your account changed while signing in. Try again.");
          throw error;
        }
        c.header("Set-Cookie", sessionCookie(settings, created.token, created.session.expiresAt - ctx.now()), { append: true });
        return { token: created.token, expiresAt: created.session.expiresAt, user: publicUser(signedIn) };
      }

      app.get("/api/auth/config", async (c) => {
        const setup = await ctx.docs.get<SetupDoc>(keys.workspace, keys.authSetup);
        const setupRequired = setup?.data.state === "pending" && !(await anyUserExists(ctx));
        const config: AuthConfig = {
          setupRequired,
          local: { enabled: settings.localLogin },
          oidc: {
            enabled: Boolean(settings.oidc),
            name: settings.oidc?.name ?? "",
            ...(setupRequired && ssoAdmitsAdmins(settings.oidc) ? { namesAdmins: true } : {}),
          },
        };
        const pageAccepted = webOriginAccepted(settings, c.req.query("origin"));
        config.origins = { publicUrl: ctx.config.publicUrl, ...(pageAccepted !== undefined && { pageAccepted }) };
        return c.json(config);
      });

      app.post("/api/auth/setup", async (c) => {
        const input = await readJson(c, SetupInput);
        await countAttempt(ctx, [{ kind: "setup-ip", value: clientBucket(c, settings), max: SETUP_ADDRESS_LIMIT }]);
        const code = sha256(normalizeCode(input.code));
        /** Throws unless setup is still open and `code` is one of its codes. */
        const checkSetup = <D extends { data: SetupDoc }>(setup: D | null, anyUser: boolean): D => {
          if (anyUser || !setup || setup.data.state !== "pending") {
            throw new HttpError(409, "setup_done", "This workspace is already set up. Sign in with your account.");
          }
          // Compare against every stored code without stopping at the first match.
          const matches = setup.data.codes.map((entry) => secretEquals(code, entry.hash));
          if (!matches.includes(true)) throw new HttpError(403, "invalid_setup_code", "The setup code is wrong. Use the code printed in the server log.");
          return setup;
        };
        // Checked before hashing, so a caller without the code cannot make the server compute one.
        checkSetup(await ctx.docs.get<SetupDoc>(keys.workspace, keys.authSetup), await anyUserExists(ctx));
        const now = ctx.now();
        const user: User = {
          id: newId("usr", now),
          email: normalizeEmail(input.email),
          name: input.name,
          role: "admin",
          passwordHash: await hashPassword(input.password, cost),
          disabled: false,
          createdAt: now,
          updatedAt: now,
        };
        await changeUsers(ctx, async (users) => {
          const setup = checkSetup(await ctx.docs.get<SetupDoc>(keys.workspace, keys.authSetup), users.length > 0);
          return {
            ops: [{ type: "put", sk: keys.authSetup, data: { state: "done" } satisfies SetupDoc, condition: { version: setup.version } }, ...createUserOps(user)],
            result: true,
          };
        });
        ctx.log("auth", "The first admin account was created through setup.", { userId: user.id });
        ctx.telemetry.metrics.authAttempts.inc({ method: "setup", outcome: "ok" });
        await ctx.audit.record({
          action: "auth.setup",
          outcome: "ok",
          actor: { userId: user.id, role: user.role },
          target: { type: "user", id: user.id },
        });
        return c.json(await signIn(c, user, "password"));
      });

      app.post("/api/auth/login", async (c) => {
        if (!settings.localLogin) throw new HttpError(403, "local_login_disabled", `Sign in with ${settings.oidc?.name ?? "single sign-on"}.`);
        const input = await readJson(c, LoginInput);
        const email = normalizeEmail(input.email);
        const address = clientBucket(c, settings);
        await countPasswordAttempt(ctx, email, address);
        const doc = await findByEmail(ctx, email);
        let user = doc?.data;
        const ok = await verifyPassword(input.password, user?.passwordHash ?? dummyHash);
        if (!user || !user.passwordHash || !ok) {
          ctx.telemetry.metrics.authAttempts.inc({ method: "password", outcome: "failed" });
          await ctx.audit.record({
            action: "auth.login",
            outcome: "failed",
            ...(user ? { target: { type: "user", id: user.id } } : {}),
            detail: { method: "password", reason: "invalid_credentials" },
          });
          throw generic();
        }
        if (user.disabled) {
          ctx.telemetry.metrics.authAttempts.inc({ method: "password", outcome: "disabled" });
          await ctx.audit.record({
            action: "auth.login",
            outcome: "denied",
            target: { type: "user", id: user.id },
            detail: { method: "password", reason: "disabled" },
          });
          throw new HttpError(403, "account_disabled", "This account is disabled. Ask an admin to enable it.");
        }
        await resetPasswordAttempts(ctx, email, address);
        if (needsRehash(user.passwordHash, cost)) user = await rehash(user, input.password);
        ctx.telemetry.metrics.authAttempts.inc({ method: "password", outcome: "ok" });
        await ctx.audit.record({
          action: "auth.login",
          outcome: "ok",
          actor: { userId: user.id, role: user.role },
          target: { type: "user", id: user.id },
          detail: { method: "password" },
        });
        return c.json(await signIn(c, user, "password"));
      });

      /** Replaces a hash made with weaker parameters, unless the password changed meanwhile. */
      async function rehash(user: User, password: string): Promise<User> {
        const old = user.passwordHash;
        const passwordHash = await hashPassword(password, cost);
        const next = await update<User>(ctx.docs, keys.workspace, keys.user(user.id), (current) =>
          current && current.passwordHash === old ? { ...current, passwordHash } : null,
        );
        // When the password changed meanwhile, `update` hands back the newer record; keep the one
        // that was verified, so signIn notices the change and refuses.
        return next?.passwordHash === passwordHash ? next : user;
      }

      app.post("/api/auth/logout-all", async (c) => {
        const viewer = viewerOf(c);
        if (viewer.via !== "session") throw new HttpError(400, "invalid_request", "The service token has no sessions to end.");
        await sessions.endAllFor(viewer.userId);
        c.header("Set-Cookie", clearCookie(settings.cookieName, settings), { append: true });
        return c.json({ ok: true });
      });

      app.post("/api/auth/logout", async (c) => {
        const sessionId = sessionIdOf(c);
        if (sessionId) await sessions.end(sessionId);
        c.header("Set-Cookie", clearCookie(settings.cookieName, settings), { append: true });
        return c.json({ ok: true });
      });

      app.get("/api/auth/me", async (c) => {
        const viewer = viewerOf(c);
        if (viewer.via === "service") return c.json(SERVICE_USER);
        const user = await getUser(ctx, viewer.userId);
        if (!user) throw notFound("Account");
        return c.json(publicUser(user.data));
      });

      app.patch("/api/auth/me", async (c) => {
        const viewer = viewerOf(c);
        if (viewer.via !== "session") throw new HttpError(400, "invalid_request", "The service token has no account to change.");
        const patch = await readJson(c, AccountPatch);
        const current = await getUser(ctx, viewer.userId);
        if (!current) throw notFound("Account");
        let passwordHash: string | undefined;
        if (patch.newPassword !== undefined) {
          if (!current.data.passwordHash) {
            throw new HttpError(400, "no_password", "Your account signs in through single sign-on. Ask an admin to set a password.");
          }
          await countPasswordAttempt(ctx, current.data.email, clientBucket(c, settings));
          if (!patch.currentPassword || !(await verifyPassword(patch.currentPassword, current.data.passwordHash))) {
            throw new HttpError(403, "wrong_password", "Your current password is wrong.");
          }
          passwordHash = await hashPassword(patch.newPassword, cost);
        }
        const next = await update<User>(ctx.docs, keys.workspace, keys.user(viewer.userId), (user) => {
          if (!user) throw notFound("Account");
          return {
            ...user,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(passwordHash ? { passwordHash } : {}),
            ...(patch.preferences ? { preferences: { ...user.preferences, ...patch.preferences } } : {}),
            updatedAt: ctx.now(),
          };
        });
        // Other devices are signed out; this one stays signed in.
        if (passwordHash) await sessions.endAllFor(viewer.userId, sessionIdOf(c));
        return c.json(publicUser(next!));
      });

      // --- Profile pictures -------------------------------------------------

      /** Each upload is a new object, so a picture's address never changes what it shows. */
      async function dropPicture(userId: string, picture: UserPicture | undefined) {
        if (!picture) return;
        await ctx.objects.delete(keys.picture(userId, picture.id)).catch((error) => {
          ctx.log("auth", "Could not delete a replaced profile picture; it stays in the object store.", { userId, error: String(error) });
        });
      }

      /** Sets or clears a person's picture and removes the one it replaces. */
      async function setPicture(userId: string, picture: UserPicture | undefined): Promise<PublicUser> {
        let previous: UserPicture | undefined;
        const next = await update<User>(ctx.docs, keys.workspace, keys.user(userId), (user) => {
          if (!user) throw notFound("Account");
          previous = user.picture;
          const { picture: _old, ...rest } = user;
          return { ...rest, ...(picture ? { picture } : {}), updatedAt: ctx.now() };
        });
        await dropPicture(userId, previous);
        return publicUser(next!);
      }

      async function sendPicture(userId: string): Promise<Response> {
        const user = await getUser(ctx, userId);
        const picture = user?.data.picture;
        const object = picture && (await ctx.objects.get(keys.picture(userId, picture.id)));
        if (!picture || !object) throw notFound("Picture");
        return new Response(object.body, {
          headers: {
            "Content-Type": picture.contentType,
            "Content-Length": String(picture.bytes),
            // Private to the signed-in person; a new upload has a new id, which clients put in the address.
            "Cache-Control": "private, max-age=86400",
            "Content-Security-Policy": "default-src 'none'; sandbox",
          },
        });
      }

      const ownAccount = (c: Context) => {
        const viewer = viewerOf(c);
        if (viewer.via !== "session") throw new HttpError(400, "invalid_request", "The service token has no account.");
        return viewer.userId;
      };

      app.get("/api/auth/me/picture", (c) => sendPicture(ownAccount(c)));

      app.put("/api/auth/me/picture", async (c) => {
        const userId = ownAccount(c);
        const { bytes, facts } = await readPicture(c.req.raw);
        const picture: UserPicture = { id: newId("pic", ctx.now()), ...facts, bytes: bytes.length, updatedAt: ctx.now() };
        await ctx.objects.put(keys.picture(userId, picture.id), bytes, { contentType: picture.contentType });
        try {
          return c.json(await setPicture(userId, picture));
        } catch (error) {
          await dropPicture(userId, picture);
          throw error;
        }
      });

      app.delete("/api/auth/me/picture", async (c) => c.json(await setPicture(ownAccount(c), undefined)));

      // --- Single sign-on ---------------------------------------------------

      const publicOrigin = new URL(settings.publicOrigin).origin;

      function parseRedirect(raw: string | undefined): Redirect | null {
        if (raw === undefined || raw === "") return { kind: "path", value: "/" };
        if (raw.length > 1000) return null;
        if (settings.appRedirects.has(raw)) return { kind: "app", value: raw };
        // A path on this server only: no scheme, no authority, no backslashes or control characters.
        if (!raw.startsWith("/") || raw.startsWith("//") || /[\\\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
        const url = URL.parse(raw, settings.publicOrigin);
        if (!url || url.origin !== publicOrigin) return null;
        // Dot segments ("/.//host", "/%2e//host", "/a/..//host") normalize to "//host", which a
        // later resolution reads as another server.
        if (url.pathname.startsWith("//") || url.pathname.includes("\\")) return null;
        return { kind: "path", value: url.pathname + url.search + url.hash };
      }

      function target(redirect: Redirect, params: Record<string, string>): string {
        if (redirect.kind === "app") {
          const url = new URL(redirect.value);
          for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
          return url.href;
        }
        const url = new URL(redirect.value, settings.publicOrigin);
        // parseRedirect only lets same-origin paths through; this guards against that ever changing.
        if (url.origin !== publicOrigin) throw new Error("A sign-in redirect resolved to another origin.");
        for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
        return url.href;
      }

      const failTo = (c: Context, redirect: Redirect, code: string) => {
        c.header("Cache-Control", "no-store");
        return c.redirect(target(redirect, { authError: code }), 302);
      };

      const needOidc = (): Oidc => {
        if (!oidc) throw new HttpError(404, "sso_not_configured", "Single sign-on is not set up on this server.");
        return oidc;
      };

      app.get("/api/auth/oidc/start", async (c) => {
        const provider = needOidc();
        const redirect = parseRedirect(c.req.query("redirect"));
        if (!redirect) throw new HttpError(400, "invalid_redirect", "The address to return to after signing in is not allowed.");
        // An app proves at the exchange that it started this flow (see ExchangeInput).
        const challenge = c.req.query("challenge");
        if (redirect.kind === "app" && (challenge === undefined || !CHALLENGE.test(challenge))) {
          throw new HttpError(400, "challenge_required", "App sign-in needs a challenge: the base64url SHA-256 of a random verifier.");
        }
        await countAttempt(ctx, [{ kind: "oidc-start-ip", value: clientBucket(c, settings), max: OIDC_START_ADDRESS_LIMIT }]);
        let request;
        try {
          request = await provider.begin(callbackUrl);
        } catch (error) {
          if (!(error instanceof OidcError)) throw error;
          ctx.log("auth", "Single sign-on could not start.", { code: error.code, message: error.message });
          return failTo(c, redirect, error.code);
        }
        // Binds the flow to this browser, so a link that finishes someone else's sign-in does nothing.
        const browser = randomToken(32);
        await ctx.docs.put(
          keys.oidcState(request.state),
          "state",
          { nonce: request.nonce, verifier: request.verifier, browser: sha256(browser), redirect, ...(redirect.kind === "app" ? { challenge } : {}) } satisfies StateDoc,
          { condition: "absent", expiresAt: ctx.now() + STATE_TTL_MS },
        );
        c.header("Set-Cookie", oidcCookie(settings, browser, STATE_TTL_MS), { append: true });
        c.header("Cache-Control", "no-store");
        return c.redirect(request.url, 302);
      });

      app.get("/api/auth/oidc/callback", async (c) => {
        const provider = needOidc();
        c.header("Set-Cookie", clearCookie(settings.oidcCookieName, settings), { append: true });
        const state = c.req.query("state") ?? "";
        const fallback: Redirect = { kind: "path", value: "/" };
        if (!/^[A-Za-z0-9_-]{20,100}$/.test(state)) return failTo(c, fallback, "invalid_state");
        const pk = keys.oidcState(state);
        const stored = await ctx.docs.get<StateDoc>(pk, "state");
        if (!stored) return failTo(c, fallback, "invalid_state");
        // Single use: whoever deletes this exact version owns the flow.
        try {
          await ctx.docs.delete(pk, "state", { condition: { version: stored.version } });
        } catch (error) {
          if (error instanceof ConditionFailedError) return failTo(c, fallback, "invalid_state");
          throw error;
        }
        const { redirect } = stored.data;
        const browser = cookieValue(c, settings.oidcCookieName);
        if (!browser || !secretEquals(sha256(browser), stored.data.browser)) return failTo(c, redirect, "invalid_state");
        if (c.req.query("error")) return failTo(c, redirect, "sso_cancelled");
        const code = c.req.query("code");
        if (!code) return failTo(c, redirect, "invalid_state");

        let user: User;
        try {
          const identity = await provider.finish({ code, redirectUri: callbackUrl, nonce: stored.data.nonce, verifier: stored.data.verifier });
          user = await userForIdentity(identity, provider);
        } catch (error) {
          if (error instanceof OidcError || (error instanceof HttpError && error.status < 500)) {
            const code = error instanceof OidcError ? error.code : error.code;
            ctx.log("auth", "Single sign-on failed.", { code, message: error.message });
            return failTo(c, redirect, code);
          }
          throw error;
        }
        c.header("Cache-Control", "no-store");
        if (redirect.kind === "app") {
          if (!stored.data.challenge) return failTo(c, redirect, "invalid_state");
          const exchange = randomToken(32);
          await ctx.docs.put(keys.oidcState(`x.${sha256(exchange)}`), "exchange", { userId: user.id, challenge: stored.data.challenge } satisfies ExchangeDoc, {
            condition: "absent",
            expiresAt: ctx.now() + EXCHANGE_TTL_MS,
          });
          return c.redirect(target(redirect, { code: exchange }), 302);
        }
        await signIn(c, user, "oidc");
        return c.redirect(target(redirect, {}), 302);
      });

      app.post("/api/auth/exchange", async (c) => {
        const { code, verifier } = await readJson(c, ExchangeInput);
        const invalid = () => new HttpError(400, "invalid_code", "This sign-in link has expired or was already used. Sign in again.");
        if (!/^[A-Za-z0-9_-]{20,100}$/.test(code)) throw invalid();
        const pk = keys.oidcState(`x.${sha256(code)}`);
        const doc = await ctx.docs.get<ExchangeDoc>(pk, "exchange");
        if (!doc) throw invalid();
        // Used up by any attempt, right or wrong, so a stolen code cannot be tried twice.
        try {
          await ctx.docs.delete(pk, "exchange", { condition: { version: doc.version } });
        } catch (error) {
          if (error instanceof ConditionFailedError) throw invalid();
          throw error;
        }
        const shown = createHash("sha256").update(verifier).digest("base64url");
        if (!doc.data.challenge || !secretEquals(shown, doc.data.challenge)) throw invalid();
        const user = await getUser(ctx, doc.data.userId);
        if (!user || user.data.disabled) throw invalid();
        return c.json(await signIn(c, user.data, "oidc"));
      });

      /** Finds or creates the account for a verified identity. Links by identity first, then by verified email. */
      async function userForIdentity(identity: Identity, provider: Oidc): Promise<User> {
        const admin = provider.isAdmin(identity);
        // With an admin mapping, the identity provider decides the role at every sign-in, both
        // ways. Without one, roles are managed here and sign-in leaves them alone.
        const mapped = ssoNamesAdmins(settings.oidc);
        const promote = async (user: User): Promise<User> => {
          const role = admin ? "admin" : "member";
          if (!mapped || user.role === role) return user;
          const next = await changeUsers(ctx, async (users) => {
            const doc = users.find((other) => other.data.id === user.id);
            if (!doc) throw new HttpError(403, "account_missing", "Your account was removed.");
            if (doc.data.role === role) return { ops: [], result: doc.data };
            const data: User = { ...doc.data, role, updatedAt: ctx.now() };
            if (enabledAdmins(users.map((other) => (other.data.id === user.id ? data : other.data))).length === 0) {
              ctx.log("auth", "Single sign-on no longer names the last admin as one; the role was kept.", { userId: user.id });
              return { ops: [], result: doc.data };
            }
            return { ops: [{ type: "put", sk: doc.sk, data, condition: { version: doc.version } }], result: data };
          });
          if (next.role !== user.role) {
            ctx.log("auth", "Single sign-on changed a role.", { userId: user.id, role: next.role });
            await sessions.endAllFor(user.id);
          }
          return next;
        };
        const linked = await findByOidc(ctx, identity.issuer, identity.subject);
        if (linked) {
          if (linked.data.disabled) throw new HttpError(403, "account_disabled", "This account is disabled. Ask an admin to enable it.");
          return promote(linked.data);
        }
        if (!identity.email) throw new HttpError(403, "email_missing", "The identity provider did not share an email address.");
        if (!identity.emailVerified) throw new HttpError(403, "email_unverified", "Verify your email address with the identity provider first.");
        const byEmail = await findByEmail(ctx, identity.email);
        if (byEmail) {
          if (byEmail.data.disabled) throw new HttpError(403, "account_disabled", "This account is disabled. Ask an admin to enable it.");
          if (byEmail.data.oidc) throw new HttpError(403, "account_linked", "This email belongs to an account linked to a different sign-in.");
          const data: User = { ...byEmail.data, oidc: { issuer: identity.issuer, subject: identity.subject }, updatedAt: ctx.now() };
          await ctx.docs.transact(keys.workspace, [
            { type: "put", sk: byEmail.sk, data, condition: { version: byEmail.version } },
            { type: "put", sk: oidcKey(identity.issuer, identity.subject), data: { userId: data.id }, condition: "absent" },
          ]);
          return promote(data);
        }
        // Naming someone in BOTYARD_ADMIN_EMAILS is adding them; otherwise the first admin could never get in.
        if (!settings.oidc?.autoCreate && !settings.oidc?.adminEmails.has(identity.email)) throw new HttpError(403, "no_account", "There is no Botyard account for you yet. Ask an admin to add you.");
        const now = ctx.now();
        const user: User = {
          id: newId("usr", now),
          email: identity.email,
          name: identity.name ?? (identity.email.split("@")[0]!.slice(0, 80) || "Member"),
          role: admin ? "admin" : "member",
          oidc: { issuer: identity.issuer, subject: identity.subject },
          disabled: false,
          createdAt: now,
          updatedAt: now,
        };
        await changeUsers(ctx, (users) => {
          if (users.some((other) => other.data.email === user.email)) throw new HttpError(409, "email_taken", "An account with this email already exists. Try again.");
          return { ops: createUserOps(user), result: true };
        });
        ctx.log("auth", "Created an account through single sign-on.", { userId: user.id, role: user.role });
        return user;
      }

      // --- User management (admin) -------------------------------------------

      app.get("/api/users", async (c) => {
        requireAdmin(c);
        const users = (await listUsers(ctx)).map((doc) => publicUser(doc.data));
        return c.json({ items: users.sort((a, b) => a.email.localeCompare(b.email)) });
      });

      app.post("/api/users", async (c) => {
        requireAdmin(c);
        const input = await readJson(c, UserInput);
        const now = ctx.now();
        const user: User = {
          id: newId("usr", now),
          email: normalizeEmail(input.email),
          name: input.name,
          role: input.role,
          ...(input.password ? { passwordHash: await hashPassword(input.password, cost) } : {}),
          disabled: false,
          createdAt: now,
          updatedAt: now,
        };
        await changeUsers(ctx, async (users) => {
          if (users.some((other) => other.data.email === user.email) || (await ctx.docs.get(keys.workspace, emailKey(user.email)))) {
            throw new HttpError(409, "email_taken", "An account with this email already exists.");
          }
          return { ops: createUserOps(user), result: true };
        });
        await ctx.audit.record({
          action: "user.create",
          outcome: "ok",
          target: { type: "user", id: user.id },
          detail: { role: user.role },
        });
        return c.json(publicUser(user), 201);
      });

      app.patch("/api/users/:id", async (c) => {
        const admin = requireAdmin(c);
        const id = c.req.param("id");
        const patch = await readJson(c, UserPatch);
        const passwordHash = patch.password !== undefined ? await hashPassword(patch.password, cost) : undefined;
        const { before, after } = await changeUsers(ctx, (users) => {
          const doc = users.find((other) => other.data.id === id);
          if (!doc) throw notFound("User");
          const next: User = {
            ...doc.data,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.role !== undefined ? { role: patch.role } : {}),
            ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {}),
            ...(passwordHash ? { passwordHash } : {}),
            updatedAt: ctx.now(),
          };
          if (next.disabled && id === admin.userId) throw new HttpError(409, "cannot_disable_self", "You cannot disable your own account.");
          lastAdminGuard(users.map((other) => (other.data.id === id ? next : other.data)));
          const ops: TransactOp[] = [{ type: "put", sk: doc.sk, data: next, condition: { version: doc.version } }];
          return { ops, result: { before: doc.data, after: next } };
        });
        if (passwordHash || before.role !== after.role || (!before.disabled && after.disabled)) await sessions.endAllFor(id);
        // A disabled person's routines and webhooks stop like a deleted person's. Enabling the account again does not restart them.
        if (!before.disabled && after.disabled) await stopOwnedBy(id, "disabling");
        await ctx.audit.record({
          action: "user.update",
          outcome: "ok",
          target: { type: "user", id },
          detail: {
            ...(before.role !== after.role ? { previousRole: before.role, newRole: after.role } : {}),
            ...(before.disabled !== after.disabled ? { disabled: after.disabled } : {}),
            ...(passwordHash ? { passwordReset: true } : {}),
          },
        });
        return c.json(publicUser(after));
      });

      app.get("/api/users/:id/picture", (c) => {
        requireAdmin(c);
        return sendPicture(c.req.param("id"));
      });

      app.delete("/api/users/:id/picture", async (c) => {
        requireAdmin(c);
        return c.json(await setPicture(c.req.param("id"), undefined));
      });

      app.delete("/api/users/:id", async (c) => {
        const admin = requireAdmin(c);
        const id = c.req.param("id");
        if (id === admin.userId) throw new HttpError(409, "cannot_delete_self", "You cannot delete your own account.");
        const removed = await changeUsers(ctx, (users) => {
          const doc = users.find((other) => other.data.id === id);
          if (!doc) throw notFound("User");
          lastAdminGuard(users.filter((other) => other.data.id !== id).map((other) => other.data));
          const ops: TransactOp[] = [
            { type: "delete", sk: doc.sk, condition: { version: doc.version } },
            { type: "delete", sk: emailKey(doc.data.email) },
          ];
          if (doc.data.oidc) ops.push({ type: "delete", sk: oidcKey(doc.data.oidc.issuer, doc.data.oidc.subject) });
          return { ops, result: doc.data };
        });
        // Their conversations stay (owner id kept); only the ability to sign in goes.
        await sessions.endAllFor(id);
        await dropPicture(id, removed.picture);
        await stopOwnedBy(id, "deleting");
        await ctx.audit.record({
          action: "user.delete",
          outcome: "ok",
          target: { type: "user", id },
          detail: { role: removed.role },
        });
        return c.json({ ok: true });
      });

      /**
       * Runs the modules' hooks that stop what a person owns (routines, webhooks) and, after a deletion, remove
       * what was private to them (their memory). One failing does not stop the others.
       */
      async function stopOwnedBy(userId: string, after: "disabling" | "deleting") {
        for (const hook of ctx.userDeletedHooks) {
          try {
            await hook(userId, after);
          } catch (error) {
            ctx.log("auth", `Cleanup after ${after} a user failed; their routines or webhooks may still be enabled, or some of their data may remain.`, { userId, error: String(error) });
          }
        }
      }
    },
  };
}

function lastAdminGuard(after: User[]) {
  if (enabledAdmins(after).length === 0) {
    throw new HttpError(409, "last_admin", "The workspace needs at least one enabled admin. Make someone else an admin first.");
  }
}

/**
 * Creates the first admin from BOTYARD_ADMIN_EMAIL + BOTYARD_ADMIN_PASSWORD, or
 * prints a one-time setup code, while no user exists. Safe when several
 * processes start at once: the admin is created in one conditional
 * transaction, and every process's code is accepted.
 */
async function ensureFirstAdmin(ctx: AppContext, settings: AuthSettings, cost: number, onSetupCode?: (code: string) => void) {
  if (await anyUserExists(ctx)) return;
  const env = ctx.config.env;
  if (env.BOTYARD_ADMIN_EMAIL && env.BOTYARD_ADMIN_PASSWORD) {
    const email = z.string().email().safeParse(normalizeEmail(env.BOTYARD_ADMIN_EMAIL));
    if (!email.success) throw new Error("BOTYARD_ADMIN_EMAIL is not a valid email address.");
    if (env.BOTYARD_ADMIN_PASSWORD.length < 10) throw new Error("BOTYARD_ADMIN_PASSWORD must have at least 10 characters.");
    const now = ctx.now();
    const user: User = {
      id: newId("usr", now),
      email: email.data,
      name: env.BOTYARD_ADMIN_NAME?.slice(0, 80) || "Admin",
      role: "admin",
      passwordHash: await hashPassword(env.BOTYARD_ADMIN_PASSWORD, cost),
      disabled: false,
      createdAt: now,
      updatedAt: now,
    };
    const created = await changeUsers(ctx, async (users) => {
      if (users.length) return { ops: [], result: false };
      const setup = await ctx.docs.get<SetupDoc>(keys.workspace, keys.authSetup);
      return {
        ops: [
          { type: "put", sk: keys.authSetup, data: { state: "done" } satisfies SetupDoc, condition: setup ? { version: setup.version } : "absent" },
          ...createUserOps(user),
        ],
        result: true,
      };
    });
    if (created) ctx.log("auth", `Created the first admin account for ${user.email} from BOTYARD_ADMIN_EMAIL.`);
    return;
  }
  const code = setupCode();
  const now = ctx.now();
  await update<SetupDoc>(ctx.docs, keys.workspace, keys.authSetup, (current) => {
    if (current?.state === "done") return null;
    const codes = current?.state === "pending" ? current.codes : [];
    return { state: "pending", codes: [...codes, { hash: sha256(normalizeCode(code)), createdAt: now }].slice(-SETUP_CODES_KEPT) };
  });
  // The only places the code appears. It works until the first admin is created.
  ctx.log("auth", `No accounts exist yet. Create the first admin in the app with this one-time setup code: ${code}`);
  // Also as plain text on stderr: in JSON log mode the line above is hard to spot, and stdout must stay JSON.
  const links = setupLinks(code, ctx.config.publicUrl, settings.trustedOrigins, Boolean(ctx.config.env.BOTYARD_WEB_DIR?.trim()));
  ctx.logger.notice(setupBanner(code, links, SETUP_CODES_KEPT));
  onSetupCode?.(code);
}

function oidcCookie(settings: AuthSettings, value: string, maxAgeMs: number) {
  return sessionCookie({ ...settings, cookieName: settings.oidcCookieName }, value, maxAgeMs);
}

const authModule = createAuthModule();
export default authModule;
