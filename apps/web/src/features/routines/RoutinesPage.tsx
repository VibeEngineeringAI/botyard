import { PlaceholderPage } from "../../app/PlaceholderPage.tsx";
import { Icon } from "../../ui/index.ts";

/** Placeholder. Replace with the real page; see apps/web/README.md. */
export function RoutinesPage() {
  return (
    <PlaceholderPage title="Routines" icon={<Icon.Routines />}>
      Run bots on a schedule or when a webhook arrives.
    </PlaceholderPage>
  );
}
