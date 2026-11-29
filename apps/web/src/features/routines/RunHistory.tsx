import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { RUN_CONVERSATION_RETENTION_MS } from "@botyard/core/rules";
import type { RoutineRun } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { shortDuration } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, EmptyState, Pill, QueryState, SectionLabel, Table } from "../../ui/index.ts";
import { useNow } from "../computers/time.ts";
import { browserTimeZone, formatRunTime, runPhase, runStatusView, triggerLabel } from "./model.ts";

export const RUN_PAGE_SIZE = 20;

/**
 * Runs, newest first, paged with the server's cursor. The key is
 * `qk.routines.runs(id)`, which every `routine.run` event invalidates, so
 * statuses move from queued to running to done on their own.
 */
/**
 * `othersItem`: an admin viewing someone else's routine. Results and run conversations belong to its creator.
 * `scheduleTimeZone`: the zone a schedule runs in, named when it is not the one times are shown in.
 */
export function RunHistory({ routineId, othersItem = false, scheduleTimeZone }: { routineId: string; othersItem?: boolean; scheduleTimeZone?: string }) {
  const query = useInfiniteQuery({
    queryKey: qk.routines.runs(routineId),
    queryFn: ({ pageParam }) => api.routines.runs(routineId, { cursor: pageParam, limit: RUN_PAGE_SIZE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
  });
  const runs = query.data?.pages.flatMap((p) => p.items) ?? [];
  const zone = browserTimeZone();
  return (
    <section aria-labelledby="runs-h" className="rounded-panel border border-line bg-surface">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <SectionLabel>
          <span id="runs-h">Run history</span>
        </SectionLabel>
        <span className="text-[12px] text-subtle">
          Times in {zone}
          {scheduleTimeZone && scheduleTimeZone !== zone && ` · the schedule runs in ${scheduleTimeZone}`}
        </span>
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
                    <RunRow key={r.id} run={r} othersItem={othersItem} />
                  ))}
                </tbody>
              </Table>
            </div>
            <ul aria-label="Runs" className="m-0 flex list-none flex-col p-0 shell:hidden">
              {runs.map((r) => (
                <RunCard key={r.id} run={r} othersItem={othersItem} />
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

/** The run's phase: a queued retry and a first queueing look different, though both are stored as "queued". */
function RunPhase({ run }: { run: RoutineRun }) {
  const v = runPhase(run);
  return (
    <Pill tone={v.tone} dot={v.hollow ? "hollow" : true}>
      {v.label}
    </Pill>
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

/**
 * Running: time since this attempt started. Finished: how long it ran.
 * Waiting for its first attempt: how long it has waited. A retry waiting for
 * a worker is not running, so it has no duration.
 */
function RunDuration({ run }: { run: RoutineRun }) {
  const waiting = run.status === "queued" && run.startedAt === undefined && run.error === undefined;
  const now = useNow((run.status === "running" && run.startedAt !== undefined) || waiting);
  if (waiting) return <span className="text-subtle">waiting {shortDuration(Math.max(0, now - run.queuedAt))}</span>;
  if (run.status === "awaiting_approval") return <span className="text-accent">paused</span>;
  if (run.startedAt === undefined || run.status === "queued") return <span className="text-subtle">—</span>;
  const end = run.finishedAt ?? (run.status === "running" ? now : undefined);
  if (end === undefined) return <span className="text-subtle">—</span>;
  const finished = run.finishedAt !== undefined ? `Finished ${formatRunTime(run.finishedAt)}` : undefined;
  return <span title={finished}>{shortDuration(Math.max(0, end - run.startedAt))}</span>;
}

function RunResult({ run, othersItem }: { run: RoutineRun; othersItem: boolean }) {
  const [open, setOpen] = useState(false);
  const text = run.error ?? run.resultPreview;
  const note = runPhase(run).note;
  if (!text) {
    if (note) return <span className="text-[13px] text-subtle">{note}</span>;
    if (run.status === "queued" || run.status === "running") return <span className="text-subtle">…</span>;
    return <span className="text-subtle">{othersItem && run.status === "succeeded" ? "Visible to its creator only" : "—"}</span>;
  }
  const long = text.length > 140;
  return (
    <div className="flex max-w-[52ch] flex-col items-start gap-1">
      {note && <span className="text-[12px] text-subtle">{note}</span>}
      <p className={cn("m-0 whitespace-pre-wrap break-words text-[13px]", run.error && "text-danger", !open && long && "line-clamp-2")}>{text}</p>
      {long && (
        <button type="button" className="text-[12px] font-medium text-accent hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

function OpenLink({ run, othersItem }: { run: RoutineRun; othersItem: boolean }) {
  // Someone else's run conversation is theirs: the link would only answer "not found".
  if (!run.conversationId || othersItem) return null;
  if (run.status === "awaiting_approval") {
    return (
      <Link to="/chats/$conversationId" params={{ conversationId: run.conversationId }} className="whitespace-nowrap text-[13px] font-medium text-accent">
        Review approval
      </Link>
    );
  }
  return <RunTranscriptLink conversationId={run.conversationId} activityAt={run.finishedAt ?? run.startedAt ?? run.queuedAt} />;
}

export function RunConversationLink({ conversationId, activityAt }: { conversationId: string; activityAt: number }) {
  if (Date.now() - activityAt >= RUN_CONVERSATION_RETENTION_MS) return <span className="text-subtle">Conversation deleted after 30 days</span>;
  return (
    <Link to="/chats/$conversationId" params={{ conversationId }} className="whitespace-nowrap text-[13px]">
      Open conversation
    </Link>
  );
}

/**
 * Like `RunConversationLink`, without claiming the conversation is gone. The
 * server deletes it in a periodic sweep 30 days after its last message (not the
 * run's finish time), so this clock can only say it may be. The chat page shows
 * "not found" once it really is.
 */
export function RunTranscriptLink({ conversationId, activityAt }: { conversationId: string; activityAt: number }) {
  const due = Date.now() - activityAt >= RUN_CONVERSATION_RETENTION_MS;
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <Link to="/chats/$conversationId" params={{ conversationId }} className="whitespace-nowrap text-[13px]">
        Open conversation
      </Link>
      {due && <span className="text-[12px] text-subtle">May be deleted (kept 30 days)</span>}
    </span>
  );
}

function RunRow({ run, othersItem }: { run: RoutineRun; othersItem: boolean }) {
  return (
    <tr>
      <td>
        <RunPhase run={run} />
      </td>
      <td>{triggerLabel[run.trigger]}</td>
      <td className="whitespace-nowrap font-mono">{formatRunTime(run.queuedAt)}</td>
      <td className="whitespace-nowrap font-mono">{run.startedAt ? formatRunTime(run.startedAt) : <span className="text-subtle">—</span>}</td>
      <td className="whitespace-nowrap font-mono">
        <RunDuration run={run} />
      </td>
      <td>
        <RunResult run={run} othersItem={othersItem} />
      </td>
      <td>
        <OpenLink run={run} othersItem={othersItem} />
      </td>
    </tr>
  );
}

function RunCard({ run, othersItem }: { run: RoutineRun; othersItem: boolean }) {
  return (
    <li className="flex flex-col gap-2 border-b border-line px-4 py-3 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <RunPhase run={run} />
        <span className="text-[13px]">{triggerLabel[run.trigger]}</span>
        <span className="ml-auto font-mono text-[12px] text-subtle">
          {formatRunTime(run.startedAt ?? run.queuedAt)} · <RunDuration run={run} />
        </span>
      </div>
      <RunResult run={run} othersItem={othersItem} />
      <OpenLink run={run} othersItem={othersItem} />
    </li>
  );
}
