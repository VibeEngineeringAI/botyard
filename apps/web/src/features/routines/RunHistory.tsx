import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { RoutineRun } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { shortDuration } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, EmptyState, Pill, QueryState, SectionLabel, Table } from "../../ui/index.ts";
import { useNow } from "../computers/time.ts";
import { formatRunTime, runStatusView, triggerLabel } from "./model.ts";

export const RUN_PAGE_SIZE = 20;

/**
 * Runs, newest first, paged with the server's cursor. The key is
 * `qk.routines.runs(id)`, which every `routine.run` event invalidates, so
 * statuses move from queued to running to done on their own.
 */
export function RunHistory({ routineId }: { routineId: string }) {
  const query = useInfiniteQuery({
    queryKey: qk.routines.runs(routineId),
    queryFn: ({ pageParam }) => api.routines.runs(routineId, { cursor: pageParam, limit: RUN_PAGE_SIZE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
  });
  const runs = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <section aria-labelledby="runs-h" className="rounded-panel border border-line bg-surface">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <SectionLabel>
          <span id="runs-h">Run history</span>
        </SectionLabel>
      </div>
      <QueryState
        query={query}
        isEmpty={(d) => d.pages.every((p) => p.items.length === 0)}
        empty={<EmptyState title="No runs yet">Runs appear here as they are queued. Press Run now to try it.</EmptyState>}
      >
        {() => (
          <>
            <div className="hidden shell:block [&>div]:rounded-none [&>div]:border-0">
              <Table aria-label="Runs" className="[&_td]:align-top">
                <thead>
                  <tr>
                    <th scope="col">Status</th>
                    <th scope="col">Trigger</th>
                    <th scope="col">Queued</th>
                    <th scope="col">Started</th>
                    <th scope="col">Duration</th>
                    <th scope="col">Result</th>
                    <th scope="col">
                      <span className="sr-only">Conversation</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((r) => (
                    <RunRow key={r.id} run={r} />
                  ))}
                </tbody>
              </Table>
            </div>
            <ul aria-label="Runs" className="m-0 flex list-none flex-col p-0 shell:hidden">
              {runs.map((r) => (
                <RunCard key={r.id} run={r} />
              ))}
            </ul>
            {query.hasNextPage && (
              <div className="flex justify-center border-t border-line p-3">
                <Button size="sm" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                  Load older runs
                </Button>
              </div>
            )}
          </>
        )}
      </QueryState>
    </section>
  );
}

export function RunStatus({ status }: { status: RoutineRun["status"] }) {
  const v = runStatusView[status];
  return (
    <Pill tone={v.tone} dot={v.hollow ? "hollow" : true}>
      {v.label}
    </Pill>
  );
}

function RunDuration({ run }: { run: RoutineRun }) {
  const now = useNow();
  if (!run.startedAt) return <span className="text-subtle">—</span>;
  const end = run.finishedAt ?? (run.status === "running" ? now : undefined);
  if (end === undefined) return <span className="text-subtle">—</span>;
  return <span>{shortDuration(end - run.startedAt)}</span>;
}

function RunResult({ run }: { run: RoutineRun }) {
  const [open, setOpen] = useState(false);
  const text = run.error ?? run.resultPreview;
  if (!text) return <span className="text-subtle">{run.status === "queued" || run.status === "running" ? "…" : "—"}</span>;
  const long = text.length > 140;
  return (
    <div className="flex max-w-[52ch] flex-col items-start gap-1">
      <p className={cn("m-0 whitespace-pre-wrap break-words text-[13px]", run.error && "text-danger", !open && long && "line-clamp-2")}>{text}</p>
      {long && (
        <button type="button" className="text-[12px] font-medium text-accent hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

function OpenLink({ run }: { run: RoutineRun }) {
  if (!run.conversationId) return null;
  return (
    <Link to="/chats/$conversationId" params={{ conversationId: run.conversationId }} className="whitespace-nowrap text-[13px]">
      Open conversation
    </Link>
  );
}

function RunRow({ run }: { run: RoutineRun }) {
  return (
    <tr>
      <td>
        <RunStatus status={run.status} />
      </td>
      <td>{triggerLabel[run.trigger]}</td>
      <td className="whitespace-nowrap font-mono">{formatRunTime(run.queuedAt)}</td>
      <td className="whitespace-nowrap font-mono">{run.startedAt ? formatRunTime(run.startedAt) : <span className="text-subtle">—</span>}</td>
      <td className="whitespace-nowrap font-mono">
        <RunDuration run={run} />
      </td>
      <td>
        <RunResult run={run} />
      </td>
      <td>
        <OpenLink run={run} />
      </td>
    </tr>
  );
}

function RunCard({ run }: { run: RoutineRun }) {
  return (
    <li className="flex flex-col gap-2 border-b border-line px-4 py-3 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <RunStatus status={run.status} />
        <span className="text-[13px]">{triggerLabel[run.trigger]}</span>
        <span className="ml-auto font-mono text-[12px] text-subtle">
          {formatRunTime(run.startedAt ?? run.queuedAt)} · <RunDuration run={run} />
        </span>
      </div>
      <RunResult run={run} />
      <OpenLink run={run} />
    </li>
  );
}
