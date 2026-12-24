import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";
import type { PublicUser } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { onDeepLink, parseAuthDeepLink } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import { onSignedOut } from "../../lib/session.ts";
import { clearSsoFlow } from "../../lib/sso.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { ErrorState, ListSkeleton } from "../../ui/index.ts";
import { releaseForeignPush } from "../account/devicePush.ts";
import { AuthLayout } from "./AuthLayout.tsx";
import { ServerAddress } from "./ServerAddress.tsx";
import { clearDrafts, dropSessionData } from "./session.ts";
import { ssoFailureSearch } from "./ssoReturn.ts";

/** Screens that work without a session. Everything else is behind the gate. */
export function isPublicPath(pathname: string): boolean {
  return /^\/(sign-in|setup|auth)(\/|$)/.test(pathname) || pathname.startsWith("/dev/");
}

/**
 * The root of the app. Public screens render bare; everything else waits for
 * the signed-in user, then renders inside the shell with that viewer.
 * A 401 from anywhere ends the session and lands on sign-in, keeping the path.
 */
export function AppRoot({ shell }: { shell: ReactNode }) {
  // Decide by what the outlet is rendering, not the location: while a redirect to /sign-in loads, the location
  // already says /sign-in but the outlet still shows the protected page, which must stay inside the gate.
  const pathname = useRouterState({ select: (s) => s.matches.at(-1)?.pathname ?? s.location.pathname });
  useSessionEnd();
  useAuthDeepLinks();
  if (isPublicPath(pathname)) return <Outlet />;
  return <AuthGate>{shell}</AuthGate>;
}

function useSessionEnd() {
  const client = useQueryClient();
  const router = useRouter();
  useEffect(
    () =>
      onSignedOut((reason, ended) => {
        const location = router.state.location;
        if (isPublicPath(location.pathname)) return;
        const user = client.getQueryData<PublicUser>(qk.auth.me);
        const hadUser = user !== undefined;
        const search =
          reason === "signed-out" ? { reason } : { redirect: location.href, reason: hadUser ? ("expired" as const) : undefined };
        if (reason === "signed-out") {
          // Only the drafts of the person who signed out, on the server they signed out of.
          if (user) clearDrafts({ server: ended.server, userId: user.id });
          // A sign-on started before signing out must not finish, or return to its page, afterwards.
          clearSsoFlow();
        }
        // Leave first so nothing still mounted refetches with no session, then drop the session's cached answers.
        void router.navigate({ to: "/sign-in", search, replace: true }).then(() => dropSessionData(client));
      }),
    [client, router],
  );
}

/**
 * Mobile: single sign-on comes back as an app link. A code goes to the /auth
 * screen (which trades it only for a flow this device started); a failure is
 * shown on the sign-in screen.
 */
function useAuthDeepLinks() {
  const router = useRouter();
  useEffect(
    () =>
      onDeepLink((url) => {
        const link = parseAuthDeepLink(url);
        if (!link) return;
        if ("code" in link) void router.navigate({ to: "/auth", search: { code: link.code }, replace: true });
        else {
          const search = ssoFailureSearch(link.authError, router.state.location);
          clearSsoFlow();
          void router.navigate({ to: "/sign-in", search, replace: true });
        }
      }),
    [router],
  );
}

function AuthGate({ children }: { children: ReactNode }) {
  const me = useQuery({ queryKey: qk.auth.me, queryFn: api.auth.me, retry: false, staleTime: 5 * 60_000 });
  const userId = me.data?.id;
  useEffect(() => {
    // A session can end without a sign-out (expired, signed out elsewhere), leaving the last person's push
    // subscription in this browser. Nothing to report if it can't be dropped: turning push on replaces it anyway.
    if (userId) void releaseForeignPush({ server: getApiBaseUrl(), userId }).catch(() => undefined);
  }, [userId]);
  if (me.data) return <ViewerProvider user={me.data}>{children}</ViewerProvider>;
  if (me.error instanceof ApiError && me.error.isUnauthorized) return <SignInRedirect />;
  if (me.error) {
    return (
      <AuthLayout title="Botyard" footer={<ServerAddress />}>
        <ErrorState title="Couldn't reach the server" message={errorMessage(me.error)} onRetry={() => void me.refetch()} />
      </AuthLayout>
    );
  }
  return (
    <div className="flex h-[var(--app-height,100dvh)] w-full items-center justify-center bg-ground" aria-busy="true">
      <ListSkeleton rows={2} label="Loading Botyard" />
    </div>
  );
}

/** Only this needs the address (to come back to it after signing in), so only it re-renders when it changes. */
function SignInRedirect() {
  const href = useRouterState({ select: (s) => s.location.href });
  return <Navigate to="/sign-in" search={{ redirect: href }} replace />;
}
