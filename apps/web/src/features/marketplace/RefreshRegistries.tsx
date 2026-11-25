import type { RegistryReport } from "@botyard/core";
import { useState, type ReactNode } from "react";
import { errorMessage } from "../../lib/api.ts";
import { Button, Dialog, ErrorState, Icon } from "../../ui/index.ts";
import { useRefreshRegistries } from "./hooks.ts";

/**
 * Calls POST /api/marketplace/refresh and shows what each registry returned.
 * `render` draws the trigger, so the column and the phone header can style it differently.
 */
export function RefreshRegistriesButton({ render }: { render: (onClick: () => void, loading: boolean) => ReactNode }) {
  const refresh = useRefreshRegistries();
  const [open, setOpen] = useState(false);
  const run = () => {
    setOpen(true);
    refresh.mutate();
  };
  return (
    <>
      {render(run, refresh.isPending)}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Refresh registries"
        description="Fetches every remote registry the server is configured with and updates the catalog."
        footer={
          <>
            {refresh.isError && (
              <Button onClick={() => refresh.mutate()} icon={<Icon.Retry size={14} />}>
                Try again
              </Button>
            )}
            <Button variant="primary" onClick={() => setOpen(false)}>
              Done
            </Button>
          </>
        }
      >
        {refresh.isPending ? (
          <p role="status" className="m-0 text-[13px] text-subtle">
            Fetching registries…
          </p>
        ) : refresh.isError ? (
          <ErrorState title="Couldn't refresh" message={errorMessage(refresh.error)} className="py-4" />
        ) : refresh.data ? (
          <RegistryReports reports={refresh.data.registries} />
        ) : null}
      </Dialog>
    </>
  );
}

export function RegistryReports({ reports }: { reports: RegistryReport[] }) {
  if (reports.length === 0) {
    return (
      <p className="m-0 text-[13px] text-subtle">
        No remote registries are configured, so only the built-in catalog is shown. Set <span className="font-mono">BOTYARD_REGISTRIES</span> on the
        server to add some.
      </p>
    );
  }
  return (
    <ul aria-label="Registry results" className="m-0 flex list-none flex-col gap-3 p-0">
      {reports.map((r, i) => (
        <li key={`${r.url}-${i}`} className="flex flex-col gap-1 rounded-panel border border-line p-3">
          <div className="flex items-center gap-2">
            <span className={r.ok ? "text-ready" : "text-danger"}>{r.ok ? <Icon.Check size={16} /> : <Icon.Alert size={16} />}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={r.url}>
              {r.url}
            </span>
          </div>
          <p className="m-0 text-[13px]">
            {r.ok ? summary(r) : `Failed: ${r.error ?? "the registry could not be read."}`}
          </p>
          {r.problems.length > 0 && (
            <ul className="m-0 list-disc pl-5 text-[12px] text-subtle">
              {r.problems.slice(0, 5).map((p, j) => (
                <li key={j}>{p}</li>
              ))}
              {r.problems.length > 5 && <li>and {r.problems.length - 5} more</li>}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function summary(r: RegistryReport): string {
  const parts = [`${r.items} ${r.items === 1 ? "item" : "items"} loaded`];
  if (r.invalid) parts.push(`${r.invalid} skipped as invalid`);
  if (r.shadowed) parts.push(`${r.shadowed} skipped because a built-in item has the same id`);
  return `${parts.join(", ")}.`;
}
