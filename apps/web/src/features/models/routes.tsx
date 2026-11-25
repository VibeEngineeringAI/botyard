/** Route components for /models and /routing, wrapped for admins only (members are sent to Chats). */
import { RequireAdmin } from "../../lib/viewer.tsx";
import { RoutingPage } from "../routing/RoutingPage.tsx";
import { ModelsLayout } from "./ModelsLayout.tsx";

export { PoliciesIndex } from "./ModelsLayout.tsx";
export { PolicyRoute } from "./PolicyPage.tsx";
export { ProfilesPage } from "./ProfilesPage.tsx";

export function ModelsRoute() {
  return (
    <RequireAdmin>
      <ModelsLayout />
    </RequireAdmin>
  );
}

export function RoutingRoute() {
  return (
    <RequireAdmin>
      <ModelsLayout>
        <RoutingPage />
      </ModelsLayout>
    </RequireAdmin>
  );
}
