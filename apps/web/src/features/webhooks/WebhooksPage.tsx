import { PlaceholderPage } from "../../app/PlaceholderPage.tsx";
import { Icon } from "../../ui/index.ts";

/** Placeholder. Replace with the real page; see apps/web/README.md. */
export function WebhooksPage() {
  return (
    <PlaceholderPage title="Webhooks" icon={<Icon.Webhooks />}>
      Receive signed, idempotent webhooks and route them to bots.
    </PlaceholderPage>
  );
}
