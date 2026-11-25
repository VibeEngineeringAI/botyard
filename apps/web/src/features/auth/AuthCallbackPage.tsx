import { useQueryClient } from "@tanstack/react-query";
import { Link, useRouter, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import type { LoginResult } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { takePendingRedirect } from "../../lib/session.ts";
import { ListSkeleton } from "../../ui/index.ts";
import { AuthLayout, FormNotice } from "./AuthLayout.tsx";
import { completeSignIn, signInError } from "./session.ts";

/** The code is single-use: one exchange per code, even if the screen mounts twice. */
const exchanges = new Map<string, Promise<{ result: LoginResult; redirect: string }>>();
function exchangeOnce(code: string): Promise<{ result: LoginResult; redirect: string }> {
  let p = exchanges.get(code);
  if (!p) {
    p = api.auth.exchange(code).then((result) => ({ result, redirect: takePendingRedirect() }));
    exchanges.set(code, p);
  }
  return p;
}

/**
 * /auth?code=… — where single sign-on lands in the desktop and mobile apps
 * (`botyard://auth?code=…`). Trades the one-time code for a session token.
 */
export function AuthCallbackPage() {
  const search = useSearch({ strict: false }) as { code?: unknown };
  const code = typeof search.code === "string" ? search.code : "";
  const client = useQueryClient();
  const router = useRouter();
  const [error, setError] = useState<string | null>(code ? null : "This sign-in link is missing its code. Sign in again.");
  useEffect(() => {
    if (!code) return;
    let live = true;
    exchangeOnce(code)
      .then(({ result, redirect }) => {
        if (!live) return;
        completeSignIn(client, result);
        router.history.replace(redirect);
      })
      .catch((err: unknown) => live && setError(signInError(err, "This sign-in link has expired or was already used. Sign in again.")));
    return () => {
      live = false;
    };
  }, [client, code, router]);

  return (
    <AuthLayout title={error ? "Couldn't sign you in" : "Signing you in"}>
      {error ? (
        <>
          <FormNotice tone="error">{error}</FormNotice>
          <Link to="/sign-in" className="text-center">
            Back to sign in
          </Link>
        </>
      ) : (
        <ListSkeleton rows={1} label="Signing you in" />
      )}
    </AuthLayout>
  );
}
