/**
 * Who is signed in, for the whole app.
 *
 *   const { user, isAdmin } = useViewer();
 *   createRoute({ ..., component: () => <RequireAdmin><ModelsPage /></RequireAdmin> })
 *
 * The auth gate (features/auth/AuthGate.tsx) renders the app only once the
 * signed-in user is known, so inside the Shell `useViewer()` always has a user.
 * Hiding things from members here is presentation only: the server already
 * sends members reduced data and answers 403 on admin routes.
 */
import type { PublicUser } from "@botyard/core";
import { mayManage } from "@botyard/core/rules";
import { Navigate } from "@tanstack/react-router";
import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from "react";
import { setTimeFormat } from "./time.ts";

export interface ViewerState {
  user: PublicUser;
  isAdmin: boolean;
  /**
   * May this person change or delete something with this creator (a bot, a
   * routine, a webhook, an install)? Its creator or an admin; things with no
   * creator are admin-only. The server's rule (`mayManage` in core), used to
   * avoid offering what it would refuse.
   */
  mayManage: (createdBy: string | undefined) => boolean;
}

const ViewerContext = createContext<ViewerState | null>(null);

export function ViewerProvider({ user, children }: { user: PublicUser; children: ReactNode }) {
  const timeFormat = user.preferences?.timeFormat;
  // Before paint, so a 24-hour preference never flashes 12-hour times. Signing out leaves the last
  // person's choice until the next sign-in, which only the sign-in screens (no times) would see.
  useLayoutEffect(() => setTimeFormat(timeFormat), [timeFormat]);
  // One object per signed-in user, so a re-render of the gate does not redraw every useViewer() reader.
  const value = useMemo<ViewerState>(
    () => ({
      user,
      isAdmin: user.role === "admin",
      mayManage: (createdBy) => mayManage({ userId: user.id, role: user.role }, createdBy),
    }),
    [user],
  );
  return <ViewerContext.Provider value={value}>{children}</ViewerContext.Provider>;
}

export function useViewer(): ViewerState {
  const viewer = useContext(ViewerContext);
  if (!viewer) throw new Error("useViewer() needs a <ViewerProvider> (the auth gate, or renderWithProviders in tests).");
  return viewer;
}

/** Renders its children for admins; sends members to Chats. */
export function RequireAdmin({ children }: { children: ReactNode }) {
  const { isAdmin } = useViewer();
  if (!isAdmin) return <Navigate to="/chats" replace />;
  return <>{children}</>;
}
