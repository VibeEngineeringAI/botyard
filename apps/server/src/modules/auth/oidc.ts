/**
 * OpenID Connect authorization-code flow with PKCE, state and nonce.
 *
 * Discovery, the token request and the flow are written here; ID-token
 * signature and claim checks use `jose` (no dependencies, no install script,
 * widely reviewed), restricted to the asymmetric algorithms below. Symmetric
 * (HS*) tokens and `alg: none` are refused.
 */
import { createHash } from "node:crypto";
import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import { z } from "zod";
import type { OidcSettings } from "../../lib/security.ts";
import { randomToken, secretEquals } from "./passwords.ts";

export const ID_TOKEN_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "Ed25519"];
const CACHE_MS = 60 * 60_000;
const JWKS_REFRESH_MIN_MS = 60_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TIMEOUT_MS = 10_000;

/** Failure with a short category for logs and the error shown to the person. Never carries provider response text. */
export class OidcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "OidcError";
    this.code = code;
  }
}

const Metadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  userinfo_endpoint: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});
type Metadata = z.infer<typeof Metadata>;

const TokenResponse = z.object({ id_token: z.string(), access_token: z.string().optional(), token_type: z.string().optional() });

export interface Identity {
  issuer: string;
  subject: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  claims: Record<string, unknown>;
}

export interface AuthorizationRequest {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
}

export interface Oidc {
  begin(redirectUri: string): Promise<AuthorizationRequest>;
  /** Trades the code for tokens and verifies the ID token. */
  finish(input: { code: string; redirectUri: string; nonce: string; verifier: string }): Promise<Identity>;
  isAdmin(identity: Identity): boolean;
}

export function createOidc(settings: OidcSettings, now: () => number, fetchImpl: typeof fetch = (...args) => fetch(...args)): Oidc {
  const issuerUrl = new URL(settings.issuer);
  let metadata: { value: Metadata; at: number } | undefined;
  let jwks: { set: ReturnType<typeof createLocalJWKSet>; at: number } | undefined;

  function checkEndpoint(value: string, what: string): URL {
    const url = URL.parse(value);
    const ok = url && !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && issuerUrl.protocol === "http:"));
    if (!ok) throw new OidcError("provider_misconfigured", `The identity provider's ${what} is not a usable https URL.`);
    return url;
  }

  async function readJson(response: Response, what: string): Promise<unknown> {
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > MAX_RESPONSE_BYTES) throw new OidcError("provider_error", `The identity provider's ${what} is too large.`);
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new OidcError("provider_error", `The identity provider's ${what} is too large.`);
    try {
      return JSON.parse(text);
    } catch {
      throw new OidcError("provider_error", `The identity provider's ${what} is not JSON.`);
    }
  }

  async function call(url: URL, init: RequestInit, what: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new OidcError("provider_unreachable", `Could not reach the identity provider for its ${what}.`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new OidcError("provider_error", `The identity provider answered HTTP ${response.status} for its ${what}.`);
    }
    return readJson(response, what);
  }

  async function discover(): Promise<Metadata> {
    if (metadata && now() - metadata.at < CACHE_MS) return metadata.value;
    const url = new URL(issuerUrl.href.replace(/\/+$/, "") + "/.well-known/openid-configuration");
    const parsed = Metadata.safeParse(await call(url, { headers: { accept: "application/json" } }, "configuration"));
    if (!parsed.success) throw new OidcError("provider_misconfigured", "The identity provider's configuration is incomplete.");
    // OpenID Connect Discovery 1.0, section 4.3: the issuer in the document must be exactly the one configured.
    if (parsed.data.issuer.replace(/\/+$/, "") !== settings.issuer) {
      throw new OidcError("provider_misconfigured", "The identity provider reports a different issuer than BOTYARD_OIDC_ISSUER.");
    }
    for (const [key, what] of [["authorization_endpoint", "authorization endpoint"], ["token_endpoint", "token endpoint"], ["jwks_uri", "key set URL"]] as const) {
      checkEndpoint(parsed.data[key], what);
    }
    if (parsed.data.userinfo_endpoint) checkEndpoint(parsed.data.userinfo_endpoint, "userinfo endpoint");
    metadata = { value: parsed.data, at: now() };
    return parsed.data;
  }

  async function keySet(force: boolean) {
    if (jwks && !force && now() - jwks.at < CACHE_MS) return jwks.set;
    if (jwks && force && now() - jwks.at < JWKS_REFRESH_MIN_MS) return jwks.set;
    const meta = await discover();
    const raw = (await call(checkEndpoint(meta.jwks_uri, "key set URL"), { headers: { accept: "application/json" } }, "key set")) as JSONWebKeySet;
    if (!raw || !Array.isArray(raw.keys)) throw new OidcError("provider_misconfigured", "The identity provider's key set is invalid.");
    // Only public signing keys; a symmetric or encryption key in the set is ignored.
    const keys = raw.keys.filter((key) => key && typeof key === "object" && key.kty !== "oct" && (key.use === undefined || key.use === "sig"));
    jwks = { set: createLocalJWKSet({ keys }), at: now() };
    return jwks.set;
  }

  async function verifyIdToken(idToken: string, nonce: string): Promise<JWTPayload> {
    const options = {
      issuer: settings.issuer,
      audience: settings.clientId,
      algorithms: ID_TOKEN_ALGORITHMS,
      currentDate: new Date(now()),
      clockTolerance: 60,
      requiredClaims: ["sub", "exp", "iat"],
    };
    let payload: JWTPayload;
    try {
      try {
        payload = (await jwtVerify(idToken, await keySet(false), options)).payload;
      } catch (error) {
        // The provider may have rotated its keys since we fetched them.
        if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
        payload = (await jwtVerify(idToken, await keySet(true), options)).payload;
      }
    } catch (error) {
      if (error instanceof OidcError) throw error;
      if (error instanceof errors.JWTExpired) throw new OidcError("token_expired", "The sign-in took too long. Try again.");
      if (error instanceof errors.JOSEAlgNotAllowed || error instanceof errors.JOSENotSupported) {
        throw new OidcError("token_invalid", "The identity provider signed the sign-in with an algorithm Botyard does not accept.");
      }
      throw new OidcError("token_invalid", "The identity provider's answer could not be verified.");
    }
    if (typeof payload.nonce !== "string" || !secretEquals(payload.nonce, nonce)) {
      throw new OidcError("token_invalid", "The identity provider's answer does not belong to this sign-in.");
    }
    // OpenID Connect Core 1.0, 3.1.3.7: with several audiences, the token must have been issued to us.
    if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== settings.clientId) {
      throw new OidcError("token_invalid", "The identity provider's answer was issued to another application.");
    }
    if (payload.azp !== undefined && payload.azp !== settings.clientId) {
      throw new OidcError("token_invalid", "The identity provider's answer was issued to another application.");
    }
    return payload;
  }

  function claimValue(claims: Record<string, unknown>, path: string): unknown {
    let value: unknown = claims;
    for (const part of path.split(".")) {
      if (!value || typeof value !== "object") return undefined;
      value = (value as Record<string, unknown>)[part];
    }
    return value;
  }

  return {
    async begin(redirectUri) {
      const meta = await discover();
      const state = randomToken(32);
      const nonce = randomToken(32);
      const verifier = randomToken(48);
      const url = new URL(meta.authorization_endpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", settings.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", settings.scopes);
      url.searchParams.set("state", state);
      url.searchParams.set("nonce", nonce);
      url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
      url.searchParams.set("code_challenge_method", "S256");
      return { url: url.href, state, nonce, verifier };
    },

    async finish({ code, redirectUri, nonce, verifier }) {
      const meta = await discover();
      const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
      if (settings.clientSecret) {
        const methods = meta.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
        if (methods.includes("client_secret_basic")) {
          const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
          headers.authorization = `Basic ${Buffer.from(`${encode(settings.clientId)}:${encode(settings.clientSecret)}`).toString("base64")}`;
        } else {
          body.set("client_id", settings.clientId);
          body.set("client_secret", settings.clientSecret);
        }
      } else {
        body.set("client_id", settings.clientId);
      }
      const tokens = TokenResponse.safeParse(await call(checkEndpoint(meta.token_endpoint, "token endpoint"), { method: "POST", headers, body }, "token response"));
      if (!tokens.success) throw new OidcError("provider_error", "The identity provider did not return an ID token.");
      const payload = await verifyIdToken(tokens.data.id_token, nonce);
      let claims: Record<string, unknown> = { ...payload };
      if (typeof claims.email !== "string" && meta.userinfo_endpoint && tokens.data.access_token) {
        const info = (await call(
          checkEndpoint(meta.userinfo_endpoint, "userinfo endpoint"),
          { headers: { authorization: `Bearer ${tokens.data.access_token}`, accept: "application/json" } },
          "userinfo",
        )) as Record<string, unknown>;
        // OpenID Connect Core 1.0, 5.3.2: userinfo is only usable when its subject matches the ID token's.
        if (info && typeof info === "object" && info.sub === payload.sub) claims = { ...info, ...claims };
      }
      const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : undefined;
      const verified = claims.email_verified === true || claims.email_verified === "true";
      const name = [claims.name, claims.preferred_username].find((value): value is string => typeof value === "string" && value.trim() !== "");
      return {
        issuer: settings.issuer,
        subject: String(payload.sub),
        ...(email ? { email } : {}),
        emailVerified: Boolean(email) && (verified || settings.trustEmail),
        ...(name ? { name: name.trim().slice(0, 80) } : {}),
        claims,
      };
    },

    isAdmin(identity) {
      if (identity.email && identity.emailVerified && settings.adminEmails.has(identity.email)) return true;
      if (!settings.adminClaim || settings.adminValue === undefined) return false;
      const value = claimValue(identity.claims, settings.adminClaim);
      return Array.isArray(value) ? value.includes(settings.adminValue) : value === settings.adminValue || (value === true && settings.adminValue === "true");
    },
  };
}
