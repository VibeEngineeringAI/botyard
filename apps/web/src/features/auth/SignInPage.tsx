import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useRouter, useSearch } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import type { AuthConfig } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { AUTH_DEEP_LINK, nativeShell, openInSystemBrowser } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import { safeRedirect, setPendingRedirect } from "../../lib/session.ts";
import { Button, ErrorState, Field, Input, ListSkeleton } from "../../ui/index.ts";
import { AuthLayout, FormNotice } from "./AuthLayout.tsx";
import { ServerAddress } from "./ServerAddress.tsx";
import { completeSignIn, signInError } from "./session.ts";

export interface SignInSearch {
  redirect?: string;
  reason?: "expired" | "signed-out";
}

export function parseSignInSearch(search: Record<string, unknown>): SignInSearch {
  const out: SignInSearch = {};
  if (typeof search.redirect === "string") out.redirect = search.redirect;
  if (search.reason === "expired" || search.reason === "signed-out") out.reason = search.reason;
  return out;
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
  if (config.data.setupRequired) return <Navigate to="/setup" replace />;
  return <SignInForms config={config.data} redirect={redirect} reason={search.reason} />;
}

function SignInForms({ config, redirect, reason }: { config: AuthConfig; redirect: string; reason?: SignInSearch["reason"] }) {
  const client = useQueryClient();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [waitingForBrowser, setWaitingForBrowser] = useState(false);
  const login = useMutation({
    mutationFn: api.auth.login,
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

  const startSso = () => {
    const shell = nativeShell();
    if (shell) {
      // Leave the WebView: the identity provider runs in the system browser and returns with botyard://auth?code=…
      setPendingRedirect(redirect);
      setWaitingForBrowser(true);
      openInSystemBrowser(api.auth.oidcStartUrl(AUTH_DEEP_LINK));
    } else {
      window.location.assign(api.auth.oidcStartUrl(redirect));
    }
  };

  const nothingEnabled = !config.local.enabled && !config.oidc.enabled;
  return (
    <AuthLayout
      title="Sign in to Botyard"
      subtitle={reason === "expired" ? undefined : "Use the account your workspace admin gave you."}
      footer={<ServerAddress />}
    >
      {reason === "expired" && <FormNotice tone="info">Your session ended. Sign in again to pick up where you left off.</FormNotice>}
      {reason === "signed-out" && <FormNotice tone="info">You're signed out.</FormNotice>}
      {error && <FormNotice tone="error">{error}</FormNotice>}
      {nothingEnabled && <FormNotice tone="error">This server has no way to sign in turned on. Ask whoever runs it to enable passwords or single sign-on.</FormNotice>}

      {config.oidc.enabled && (
        <div className="flex flex-col gap-2">
          <Button variant={config.local.enabled ? "secondary" : "primary"} className="w-full" onClick={startSso} disabled={waitingForBrowser}>
            Continue with {config.oidc.name || "single sign-on"}
          </Button>
          {waitingForBrowser && (
            <p role="status" className="m-0 text-center text-[13px] text-subtle">
              Finish signing in in your browser. The app continues when you're done.{" "}
              <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-accent underline" onClick={() => setWaitingForBrowser(false)}>
                Cancel
              </button>
            </p>
          )}
        </div>
      )}

      {config.oidc.enabled && config.local.enabled && (
        <div className="flex items-center gap-3 text-[12px] text-subtle" aria-hidden="true">
          <span className="h-px flex-1 bg-line" />
          or
          <span className="h-px flex-1 bg-line" />
        </div>
      )}

      {config.local.enabled && (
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
