import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { Computer, ComputerEvent } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, EmptyState, QueryState, SectionLabel, Select, toneText } from "../../ui/index.ts";
import { clockSeconds, eventLabel, eventTone } from "./model.ts";

/**
 * Newest first. The key sits under `qk.computers.events`, so every
 * `computer.event` from the live stream refetches it. "Pause" freezes the list
 * on screen without dropping anything.
 */
export function EventLog({ computers }: { computers: Computer[] }) {
  const [computerId, setComputerId] = useState("");
  const [frozen, setFrozen] = useState<ComputerEvent[] | null>(null);
  const query = useQuery({
    queryKey: [...qk.computers.events, computerId || "all"],
    queryFn: () => api.computers.events({ limit: 100, computerId: computerId || undefined }),
  });
  const names = new Map(computers.map((c) => [c.id, c.name]));
  return (
    <section aria-labelledby="log-h" className="flex flex-col rounded-panel border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <SectionLabel className="mr-auto">
          <span id="log-h">Event log</span>
        </SectionLabel>
        <label htmlFor="log-filter" className="sr-only">
          Show events for
        </label>
        <Select id="log-filter" className="!w-[180px]" value={computerId} onChange={(e) => (setComputerId(e.target.value), setFrozen(null))}>
          <option value="">All computers</option>
          {computers.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        <Button size="sm" aria-pressed={frozen !== null} onClick={() => setFrozen(frozen ? null : (query.data?.items ?? []))}>
          {frozen ? "Resume" : "Pause"}
        </Button>
      </div>
      <QueryState
        query={query}
        isEmpty={(d) => (frozen ?? d.items).length === 0}
        empty={<EmptyState title="No events yet">Starting, leasing, idling and stopping computers all show up here.</EmptyState>}
      >
        {(d) => (
          <ol aria-live={frozen ? "off" : "polite"} className="m-0 flex max-h-[360px] list-none flex-col overflow-y-auto px-4 py-2 font-mono text-[12.5px] leading-[1.9]">
            {(frozen ?? d.items).map((e) => (
              <li key={e.id} className="flex gap-4 max-shell:flex-wrap max-shell:gap-x-3 max-shell:gap-y-0 max-shell:py-1">
                <time dateTime={new Date(e.at).toISOString()} className="shrink-0 text-subtle" title={new Date(e.at).toLocaleString()}>
                  {clockSeconds(e.at)}
                </time>
                <span className={cn("w-[120px] shrink-0", toneText[eventTone[e.type]] ?? "text-ink")}>{eventLabel[e.type] ?? e.type}</span>
                <span className="min-w-0 break-words">
                  {names.get(e.computerId) ?? e.computerId}
                  {e.detail && <span className="text-subtle"> · {e.detail}</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </QueryState>
      {frozen && <p className="m-0 border-t border-line px-4 py-2 text-[12px] text-subtle">Paused. New events are still recorded; resume to see them.</p>}
    </section>
  );
}
