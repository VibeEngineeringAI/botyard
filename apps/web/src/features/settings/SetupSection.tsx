import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { SetupCheck, SetupCheckStatus } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Card, ListSkeleton, Pill, QueryState } from "../../ui/index.ts";
import { SettingsSection } from "./SettingsSection.tsx";

const pills: Record<SetupCheckStatus, { label: string; tone: "ready" | "neutral" | "accent" | "danger" }> = {
  error: { label: "Problem", tone: "danger" },
  warning: { label: "Check this", tone: "accent" },
  todo: { label: "To do", tone: "neutral" },
  ok: { label: "Done", tone: "ready" },
};
const order: SetupCheckStatus[] = ["error", "warning", "todo", "ok"];

/** [admin] What still stands between this workspace and a team: the checks of `botyard doctor`, worst first. */
export function SetupSection() {
  const report = useQuery({ queryKey: qk.setupReport, queryFn: api.settings.setup, staleTime: 60_000 });
  return (
    <SettingsSection
      id="setup"
      title="Setup"
      description="Whether this workspace is ready for a team."
      action={
        <Button loading={report.isFetching && !report.isPending} onClick={() => void report.refetch()}>
          Check again
        </Button>
      }
    >
      <QueryState query={report} loading={<ListSkeleton rows={3} label="Checking the setup" />} errorTitle="Couldn't check the setup">
        {({ checks }) => {
          const open = checks.filter((check) => check.status !== "ok").sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
          const done = checks.filter((check) => check.status === "ok");
          return (
            <Card className="overflow-hidden p-0">
              {open.length ? <CheckList label="Left to do" checks={open} /> : <p className="m-0 px-4 py-3 text-[13px]">Everything is ready.</p>}
              {done.length > 0 && (
                <details className="border-t border-line">
                  <summary className="cursor-pointer px-4 py-3 text-[13px] text-subtle">{done.length} done</summary>
                  <CheckList label="Done" checks={done} />
                </details>
              )}
            </Card>
          );
        }}
      </QueryState>
    </SettingsSection>
  );
}

function CheckList({ label, checks }: { label: string; checks: SetupCheck[] }) {
  return (
    <ul className="m-0 list-none p-0" aria-label={label}>
      {checks.map((check) => (
        <li key={check.id} className="flex items-start gap-3 border-b border-line px-4 py-3 last:border-b-0">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 [overflow-wrap:anywhere]">
            <strong className="font-semibold">{check.title}</strong>
            <span className="text-[13px]">{check.message}</span>
            {check.fix && <span className="text-[13px] text-subtle">{check.fix}</span>}
            {check.id === "models" && check.status !== "ok" && (
              <Link to="/models/providers" className="self-start text-[13px] font-medium">
                Add a model provider
              </Link>
            )}
          </div>
          <Pill tone={pills[check.status].tone} dot>
            {pills[check.status].label}
          </Pill>
        </li>
      ))}
    </ul>
  );
}
