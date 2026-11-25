import { PageHeader } from "../../ui/index.ts";
import { DeviceSettings } from "./DeviceSettings.tsx";

/**
 * Placeholder. The settings agent replaces this page (providers, storage,
 * coordinator policy). Keep <DeviceSettings /> somewhere on it: it is the only
 * place to switch theme and set the server address/token.
 */
export function SettingsPage() {
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader title="Settings" />
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4 overflow-y-auto p-4 shell:p-6">
        <DeviceSettings />
        <p className="m-0 text-[13px] text-subtle">Providers, storage and the coordinator policy are coming soon.</p>
      </div>
    </main>
  );
}
