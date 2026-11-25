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
import { Navigate } from "@tanstack/react-router";
import { createContext, useContext, type ReactNode } from "react";

export interface ViewerState {
  user: PublicUser;
  isAdmin: boolean;
}

const ViewerContext = createContext<ViewerState | null>(null);

export function ViewerProvider({ user, children }: { user: PublicUser; children: ReactNode }) {
  return <ViewerContext.Provider value={{ user, isAdmin: user.role === "admin" }}>{children}</ViewerContext.Provider>;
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
