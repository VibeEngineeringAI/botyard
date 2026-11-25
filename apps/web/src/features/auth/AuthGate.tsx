import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";
import type { PublicUser } from "@botyard/core";
import { api, ApiError, errorMessage } from "../../lib/api.ts";
import { authCodeFromDeepLink, onDeepLink } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import { onSignedOut } from "../../lib/session.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { ErrorState, ListSkeleton } from "../../ui/index.ts";
import { AuthLayout } from "./AuthLayout.tsx";
import { ServerAddress } from "./ServerAddress.tsx";
import { dropSessionData } from "./session.ts";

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
  const pathname = useRouterState({ select: (s) => s.location.pathname });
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
      onSignedOut((reason) => {
        const location = router.state.location;
        if (isPublicPath(location.pathname)) return;
        const hadUser = client.getQueryData<PublicUser>(qk.auth.me) !== undefined;
        const search =
          reason === "signed-out" ? { reason } : { redirect: location.href, reason: hadUser ? ("expired" as const) : undefined };
        // Leave first so nothing still mounted refetches with no session, then drop the session's cached answers.
        void router.navigate({ to: "/sign-in", search, replace: true }).then(() => dropSessionData(client));
      }),
    [client, router],
  );
}

/** Mobile: single sign-on comes back as an app link; hand its code to the /auth screen. */
function useAuthDeepLinks() {
  const router = useRouter();
  useEffect(
    () =>
      onDeepLink((url) => {
        const code = authCodeFromDeepLink(url);
        if (code) void router.navigate({ to: "/auth", search: { code }, replace: true });
      }),
    [router],
  );
}

function AuthGate({ children }: { children: ReactNode }) {
  const me = useQuery({ queryKey: qk.auth.me, queryFn: api.auth.me, retry: false, staleTime: 5 * 60_000 });
  const href = useRouterState({ select: (s) => s.location.href });
  if (me.data) return <ViewerProvider user={me.data}>{children}</ViewerProvider>;
  if (me.error instanceof ApiError && me.error.isUnauthorized) return <Navigate to="/sign-in" search={{ redirect: href }} replace />;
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
