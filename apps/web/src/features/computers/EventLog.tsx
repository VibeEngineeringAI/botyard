import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { Computer, ComputerEvent } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { shortDuration } from "../../lib/format.ts";
import { formatDateTime, useTimeFormat } from "../../lib/time.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, EmptyState, Pill, QueryState, SectionLabel, Select, toneText } from "../../ui/index.ts";
import { eventLabel, eventStamp, eventTone } from "./model.ts";

/**
 * Newest first. The key sits under `qk.computers.events`, so every
 * `computer.event` from the live stream refetches it. "Pause" freezes the list
 * on screen and stops refetching until resumed; nothing is dropped on the server.
 *
 * The computer filter is controlled when `computerId` is passed (the page's
 * "View events" action sets it), and local otherwise.
 */
export function EventLog({
  computers,
  computerId: controlled,
  onComputerIdChange,
}: {
  computers: Computer[];
  computerId?: string;
  onComputerIdChange?: (id: string) => void;
}) {
  const [local, setLocal] = useState("");
  const computerId = controlled ?? local;
  const setComputerId = onComputerIdChange ?? setLocal;
  // Frozen for one filter only: changing the filter, here or from a row, resumes.
  const [frozen, setFrozen] = useState<{ computerId: string; items: ComputerEvent[] } | null>(null);
  const paused = frozen && frozen.computerId === computerId ? frozen.items : null;
  const query = useQuery({
    queryKey: [...qk.computers.events, computerId || "all"],
    queryFn: () => api.computers.events({ limit: 100, computerId: computerId || undefined }),
    enabled: paused === null,
  });
  const names = new Map(computers.map((c) => [c.id, c.name]));
  const now = Date.now();
  useTimeFormat(); // eventStamp follows the time-format preference
  return (
    <section aria-labelledby="log-h" className="flex flex-col rounded-panel border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <SectionLabel className="mr-auto">
          <span id="log-h">Event log</span>
        </SectionLabel>
        {paused && (
          <Pill tone="busy" dot="hollow">
            Paused
          </Pill>
        )}
        <label htmlFor="log-filter" className="sr-only">
          Show events for
        </label>
        <Select id="log-filter" className="!w-[180px]" value={computerId} onChange={(e) => setComputerId(e.target.value)}>
          <option value="">All computers</option>
          {computers.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        <Button size="sm" aria-pressed={paused !== null} disabled={!paused && !query.data} onClick={() => setFrozen(paused ? null : { computerId, items: query.data?.items ?? [] })}>
          {paused ? "Resume" : "Pause"}
        </Button>
      </div>
      <QueryState
        query={query}
        isEmpty={(d) => (paused ?? d.items).length === 0}
        empty={<EmptyState title="No events yet">Starting, using, idling and stopping computers all show up here.</EmptyState>}
      >
        {(d) => (
          <ol aria-live={paused ? "off" : "polite"} className="m-0 flex max-h-[360px] list-none flex-col overflow-y-auto px-4 py-2 font-mono text-[12.5px] leading-[1.9]">
            {(paused ?? d.items).map((e) => (
              <li key={e.id} className="flex gap-4 max-shell:flex-wrap max-shell:gap-x-3 max-shell:gap-y-0 max-shell:py-1">
                <time dateTime={new Date(e.at).toISOString()} className="shrink-0 text-subtle" title={formatDateTime(e.at, { weekday: true, year: true, seconds: true, zone: true })}>
                  {eventStamp(e.at, now)}
                </time>
                <span className={cn("w-[120px] shrink-0", toneText[eventTone[e.type]] ?? "text-ink")}>{eventLabel[e.type] ?? e.type}</span>
                <span className="min-w-0 break-words">
                  {names.get(e.computerId) ?? e.computerId}
                  {e.detail && <span className="text-subtle"> · {e.detail}</span>}
                  {e.durationMs !== undefined && <span className="text-subtle"> · took {shortDuration(e.durationMs)}</span>}
                  {e.hostId && <span className="text-subtle" title="Host that ran this step"> · on {e.hostId}</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </QueryState>
      {paused && <p className="m-0 border-t border-line px-4 py-2 text-[12px] text-subtle">Paused: the list is not updating. New events are still recorded; resume to see them.</p>}
    </section>
  );
}
