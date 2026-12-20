import type { UseQueryResult } from "@tanstack/react-query";
import type { AuthConfig, PublicUser } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { credentialMode } from "../../lib/connection.ts";
import { nativeShell } from "../../lib/native.ts";
import { Button, Icon } from "../../ui/index.ts";

/**
 * How this device can use single sign-on: the same rule the sign-in page applies before it offers
 * the button. The apps hand it to the system browser; a browser can only finish it when the API is
 * on the page's own origin (cookie mode), since the session cookie lands on the API's address.
 * Kept in step with `ssoRoute()` in features/auth/SignInPage.tsx; use that one where it exists.
 */
export function ssoRoute(): "app" | "browser" | "unavailable" {
  if (nativeShell()) return "app";
  return credentialMode() === "cookie" ? "browser" : "unavailable";
}

/** How people can sign in on this server right now (GET /api/auth/config), as seen from this device. */
export interface SignIn {
  password: boolean;
  /** The single sign-on button's name (e.g. "Pocket ID"), or null when the server has none. */
  sso: string | null;
  /** Whether this device can finish single sign-on, i.e. the sign-in page offers it here. */
  ssoHere: boolean;
}

export function signInOf(config: AuthConfig | undefined): SignIn | null {
  if (!config) return null;
  const sso = config.oidc.enabled ? config.oidc.name.trim() || "single sign-on" : null;
  return { password: config.local.enabled, sso, ssoHere: sso !== null && ssoRoute() !== "unavailable" };
}

/** What the account page says about how this person signs in. One answer, so its cards never disagree. */
export interface AccountSignIn {
  /** "Signs in with": only ways the sign-in page offers on this device, unless none is. */
  ways: string;
  /** Password card text for an account that has no password: where things stand, and what to do. */
  noPassword: { status: string; action: string };
}

export function accountSignIn(user: PublicUser, signIn: SignIn): AccountSignIn {
  const name = signIn.sso;
  const here = [user.hasPassword && signIn.password ? "Password" : null];
  // Single sign-on links an account by its email address on first use.
  if (name && signIn.ssoHere && (user.oidc || !here[0])) here.push(user.oidc ? name : `${name}, with this email address`);
  const found = here.filter(Boolean).join(" and ");
  const ways = found || (name ? `${name}, from the server's own address or the desktop and mobile apps` : "Nothing, once this session ends");

  const status = !name
    ? "Your account has no password, and this server no longer offers single sign-on, so you can't sign in again once this session ends."
    : signIn.ssoHere
      ? `You sign in with ${name}. Your account has no password.`
      : `You sign in with ${name}, which only works when Botyard is opened from the server's own address or in the desktop or mobile app. Your account has no password.`;
  let action: string;
  if (!signIn.password) {
    action = name ? "This server doesn't allow signing in with a password, so there's nothing to set up here." : "This server has no way to sign in turned on. Ask whoever runs it to turn one on.";
  } else {
    const lead = !name ? "Before you sign out, " : signIn.ssoHere ? "To also sign in with a password, " : "To sign in from this address, ";
    action = `${lead}${user.role === "admin" ? "set a password for yourself in Settings, under Users." : "ask an admin to set a password for you."} You can change it here afterwards.`;
  }
  return { ways, noPassword: { status, action } };
}

/**
 * Stands in for anything that depends on the server's sign-in options until they are known, so no
 * form acts on a guess. Renders nothing once they are.
 */
export function SignInCheck({ config }: { config: UseQueryResult<AuthConfig> }) {
  if (config.data) return null;
  if (config.isError) {
    return (
      <div role="alert" className="flex flex-col items-start gap-2 text-[13px]">
        <p className="m-0 text-danger">Couldn't check how people sign in on this server: {errorMessage(config.error)}</p>
        <Button size="sm" icon={<Icon.Retry size={14} />} loading={config.isFetching} onClick={() => void config.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <p role="status" className="m-0 text-[13px] text-subtle">
      Checking how people sign in on this server…
    </p>
  );
}
