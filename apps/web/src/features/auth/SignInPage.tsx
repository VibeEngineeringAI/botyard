import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent } from "react";
import type { AuthConfig } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { credentialMode } from "../../lib/connection.ts";
import { AUTH_DEEP_LINK, nativeShell, openInSystemBrowser } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import { safeRedirect, withinSession } from "../../lib/session.ts";
import { authErrorMessage, beginSsoFlow, clearSsoFlow, parseAuthError } from "../../lib/sso.ts";
import { Button, ErrorState, Field, Input, ListSkeleton } from "../../ui/index.ts";
import { AuthLayout, FormNotice } from "./AuthLayout.tsx";
import { ServerAddress } from "./ServerAddress.tsx";
import { OriginNotice } from "./OriginNotice.tsx";
import { isForbiddenOrigin } from "../../lib/publicAddress.ts";
import { completeSignIn, signInError } from "./session.ts";

export interface SignInSearch {
  redirect?: string;
  reason?: "expired" | "signed-out";
  /** Why single sign-on failed, as the server's code (`?authError=`). */
  authError?: string;
}

/**
 * A failed single sign-on in the browser comes back to the page it was
 * started for with `?authError=` (e.g. `/chats?authError=sso_cancelled`); the
 * auth gate then sends the signed-out visitor here with that page as
 * `redirect`. The code is lifted out of the redirect so it shows here once.
 */
export function parseSignInSearch(search: Record<string, unknown>): SignInSearch {
  const out: SignInSearch = {};
  let authError = parseAuthError(search.authError);
  if (typeof search.redirect === "string") {
    const url = URL.parse(search.redirect, "http://app.invalid");
    const nested = url?.searchParams.get("authError");
    if (url && nested !== null && nested !== undefined) {
      authError ??= parseAuthError(nested);
      url.searchParams.delete("authError");
      out.redirect = url.pathname + url.search + url.hash;
    } else out.redirect = search.redirect;
  }
  if (search.reason === "expired" || search.reason === "signed-out") out.reason = search.reason;
  if (authError) out.authError = authError;
  return out;
}

/**
 * How this device can use single sign-on. The apps hand it to the system
 * browser and trade a one-time code. A browser can only use the session cookie
 * the server sets on its own address, so a page that talks to an API on another
 * origin (bearer mode) would end up on the API's address, still signed out here.
 */
export function ssoRoute(): "app" | "browser" | "unavailable" {
  if (nativeShell()) return "app";
  return credentialMode() === "cookie" ? "browser" : "unavailable";
}

export function useAuthConfig() {
  return useQuery({ queryKey: qk.auth.config, queryFn: api.auth.config, retry: false, staleTime: 60_000 });
}

/** /sign-in: email and password, single sign-on, or both, as the server allows. */
export function SignInPage() {
  const search = useSearch({ strict: false }) as SignInSearch;
  const config = useAuthConfig();
  const redirect = safeRedirect(search.redirect);

  if (config.isPending) {
    return (
      <AuthLayout title="Sign in to Botyard">
        <ListSkeleton rows={2} label="Loading sign-in options" />
      </AuthLayout>
    );
  }
  if (config.error) {
    return (
      <AuthLayout title="Sign in to Botyard" footer={<ServerAddress />}>
        <ErrorState title="Couldn't reach the server" message={errorMessage(config.error)} onRetry={() => void config.refetch()} />
      </AuthLayout>
    );
  }
  // An admin the identity provider names can sign in right away; everyone else starts with the setup code.
  if (config.data.setupRequired && !(config.data.oidc.namesAdmins && ssoRoute() !== "unavailable")) return <Navigate to="/setup" replace />;
  return <SignInForms config={config.data} redirect={redirect} reason={search.reason} authError={search.authError} />;
}

function SignInForms({ config, redirect, reason, authError }: { config: AuthConfig; redirect: string; reason?: SignInSearch["reason"]; authError?: string }) {
  const client = useQueryClient();
  const router = useRouter();
  const [error, setError] = useState<string | null>(() => (authError ? authErrorMessage(authError) : null));
  const [waitingForBrowser, setWaitingForBrowser] = useState(false);
  // Whatever flow was pending has failed: its code will not come. (The app may
  // still be on this screen, waiting for the browser, when the failure arrives.)
  useEffect(() => {
    if (!authError) return;
    clearSsoFlow();
    setWaitingForBrowser(false);
    setError(authErrorMessage(authError));
  }, [authError]);
  const login = useMutation({
    // Kept only while this device still talks to the server it asked (its token would go to the new one).
    mutationFn: (input: Parameters<typeof api.auth.login>[0]) => withinSession(() => api.auth.login(input)),
    onSuccess: (result) => {
      completeSignIn(client, result);
      router.history.replace(redirect);
    },
    onError: (err) => setError(signInError(err)),
  });

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const email = String(data.get("email") ?? "").trim();
    const password = String(data.get("password") ?? "");
    const passwordInput = form.elements.namedItem("password") as HTMLInputElement | null;
    setError(null);
    // The password lives only in the field and this request (never React state): clear it once sent.
    login.mutate({ email, password }, { onSettled: () => passwordInput && (passwordInput.value = "") });
  };

  const route = ssoRoute();
  const startSso = async () => {
    setError(null);
    if (route === "unavailable") return;
    if (route === "app") {
      // Leave the WebView: the identity provider runs in the system browser and returns with botyard://auth?code=…
      // The code can only be traded with the verifier kept here (lib/sso.ts).
      try {
        const { challenge } = await beginSsoFlow(redirect);
        setWaitingForBrowser(true);
        openInSystemBrowser(api.auth.oidcStartUrl(AUTH_DEEP_LINK, challenge));
      } catch (err) {
        setError(errorMessage(err));
      }
    } else {
      window.location.assign(api.auth.oidcStartUrl(redirect));
    }
  };
  const cancelSso = () => {
    clearSsoFlow();
    setWaitingForBrowser(false);
  };

  const ssoHere = config.oidc.enabled && route !== "unavailable";
  const ssoElsewhere = config.oidc.enabled && route === "unavailable";
  const ssoName = config.oidc.name || "single sign-on";
  // Nobody has a password yet: the first admin comes in through the provider, or with the setup code.
  const firstSignIn = config.setupRequired;
  const passwordForm = config.local.enabled && !firstSignIn;
  const nothingEnabled = !config.local.enabled && !config.oidc.enabled;
  return (
    <AuthLayout
      title="Sign in to Botyard"
      subtitle={
        firstSignIn
          ? `Nobody has signed in yet. Continue with ${ssoName} as one of the admins named on the server.`
          : reason === "expired"
            ? undefined
            : "Use the account your workspace admin gave you."
      }
      footer={<ServerAddress />}
    >
      {reason === "expired" && <FormNotice tone="info">Your session ended. Sign in again to pick up where you left off.</FormNotice>}
      {reason === "signed-out" && <FormNotice tone="info">You're signed out.</FormNotice>}
      <OriginNotice config={config} error={login.error} />
      {error && !isForbiddenOrigin(login.error) && <FormNotice tone="error">{error}</FormNotice>}
      {nothingEnabled && <FormNotice tone="error">This server has no way to sign in turned on. Ask whoever runs it to enable passwords or single sign-on.</FormNotice>}
      {ssoElsewhere && (
        <FormNotice tone={config.local.enabled ? "info" : "error"}>
          {config.local.enabled
            ? `Signing in with ${ssoName} only works when Botyard is opened from the server's own address. Here, sign in with your email and password.`
            : `Signing in with ${ssoName} only works when Botyard is opened from the server's own address, and this server has passwords turned off. Open Botyard from the server's address, or use the desktop or mobile app.`}
        </FormNotice>
      )}

      {ssoHere && (
        <div className="flex flex-col gap-2">
          <Button variant={passwordForm ? "secondary" : "primary"} className="w-full" onClick={() => void startSso()} disabled={waitingForBrowser}>
            Continue with {ssoName}
          </Button>
          {waitingForBrowser && (
            <p role="status" className="m-0 text-center text-[13px] text-subtle">
              Finish signing in in your browser. The app continues when you're done.{" "}
              <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-accent underline" onClick={cancelSso}>
                Cancel
              </button>
            </p>
          )}
        </div>
      )}

      {firstSignIn && config.local.enabled && (
        <p className="m-0 text-center text-[13px] text-subtle">
          Or <Link to="/setup">set up with the code from the server log</Link>.
        </p>
      )}

      {ssoHere && passwordForm && (
        <div className="flex items-center gap-3 text-[12px] text-subtle" aria-hidden="true">
          <span className="h-px flex-1 bg-line" />
          or
          <span className="h-px flex-1 bg-line" />
        </div>
      )}

      {passwordForm && (
        <form className="flex flex-col gap-4" onSubmit={onSubmit} aria-label="Sign in with email">
          <Field label="Email">
            {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="email" type="email" autoComplete="username" required autoFocus />}
          </Field>
          <Field label="Password">
            {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} name="password" type="password" autoComplete="current-password" required />}
          </Field>
          <Button type="submit" variant="primary" className="w-full" loading={login.isPending}>
            Sign in
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}
