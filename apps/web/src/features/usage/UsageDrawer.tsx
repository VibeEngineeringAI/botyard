import { useQuery } from "@tanstack/react-query";
import { Fragment } from "react";
import type { ListPrice, ModelProfile, PublicProvider, RoutingDecision, UsageCounters, UsageDimension } from "@botyard/core";
import { callPrice, tokenCharge } from "@botyard/core/rules";
import { api, errorMessage, type UsageQuery } from "../../lib/api.ts";
import { GapNotice, ScanStatus, searchedText } from "../routing/PagingStatus.tsx";
import { useDecisionPages } from "../routing/useDecisionPages.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, DefinitionList, Drawer, Icon, QueryState, SectionLabel } from "../../ui/index.ts";
import { useProfileMap } from "../models/hooks.ts";
import { tokens } from "../models/logic.ts";
import { DIMENSIONS, count, filterOf, fold, money, periodLabel, sortValue, spend, type Group, type Span, type UsageFilters } from "./logic.ts";
import type { Named } from "./names.ts";

const CALLS_PAGE = 20;
const CALLS = { one: "call", many: "calls" };

interface UsageDrawerProps {
  group: Group;
  dimension: UsageDimension;
  span: Span;
  rangeLabel: string;
  /** The page's filters; the drawer adds the group's own. */
  filters: UsageFilters;
  named: (ref: Group["ref"]) => Named;
  onClose: () => void;
  onOpenDecision: (decision: RoutingDecision) => void;
  /** Narrow the whole page to this group. */
  onNarrow: () => void;
}

const requests = (n: number) => `${count(n)} ${n === 1 ? "request" : "requests"}`;

/** Rows for a cost: the amount, how much of it is an estimate, and what has no price and is left out. */
function spendRows(label: string, c: UsageCounters, suffix = ""): [string, string][] {
  const priced = c.costUsd > 0 || c.unpricedRequests === 0;
  return [
    ...(priced ? ([[label, `${spend({ ...c, unpricedRequests: 0 }).text}${suffix}`]] as [string, string][]) : []),
    ...(c.estimatedUsd > 0 && c.costUsd - c.estimatedUsd > 1e-9 ? ([["Of that, estimated", money(c.estimatedUsd)]] as [string, string][]) : []),
    ...(c.unpricedRequests > 0 ? ([[priced ? "Not priced" : label, `${priced ? "" : "No price: "}${requests(c.unpricedRequests)}, ${tokens(c.unpricedTokens)} tokens${priced ? "" : suffix}`]] as [string, string][]) : []),
  ];
}

/** One row of the page's table, opened: its figures, what they are made of, and the calls behind them. */
export function UsageDrawer({ group, dimension, span, rangeLabel, filters, named, onClose, onOpenDecision, onNarrow }: UsageDrawerProps) {
  const name = named(group.ref);
  const own = filterOf(group.ref);
  const others = DIMENSIONS.map((d) => d.id).filter((id) => id !== dimension && id !== "provider");
  // The last 24 hours are part of two UTC days, so that range is read by hour and cut to its periods.
  const hourly = span.bucket === "hour";
  const query: UsageQuery = { from: span.from, to: span.to, bucket: hourly ? "hour" : "all", by: others, ...filters, ...own };
  const parts = useQuery({ queryKey: qk.usage.report(query), queryFn: () => api.usage.report(query) });
  const subject = group.ref.userId ? { kind: "user" as const, id: group.ref.userId } : group.ref.botId ? { kind: "bot" as const, id: group.ref.botId } : undefined;
  const month = useQuery({ queryKey: qk.usage.subject(subject?.kind ?? "none", subject?.id ?? ""), queryFn: () => api.usage.subject(subject!.kind, subject!.id), enabled: subject !== undefined });

  const callFilters = { ...filters, ...own, since: span.since, until: span.until };
  const calls = useDecisionPages(qk.usage.calls(callFilters), { ...callFilters, limit: CALLS_PAGE });
  const { items } = calls;
  const priceOf = usePriceOf();
  const t = group.total;

  return (
    <Drawer open onClose={onClose} title={name.label} className="shell:w-[min(460px,100vw)]">
      <div className="flex flex-col gap-5 p-4">
        <section aria-label="Totals" className="flex flex-col gap-2">
          <SectionLabel as="h3">Last {rangeLabel}</SectionLabel>
          <DefinitionList
            items={[
              ...spendRows("Spend", t),
              ["Requests", t.failed > 0 ? `${count(t.requests)} (${count(t.failed)} without an answer)` : count(t.requests)],
              ["Input tokens", t.cacheReadTokens > 0 ? `${tokens(t.inputTokens)} (${tokens(t.cacheReadTokens)} read from cache)` : tokens(t.inputTokens)],
              ["Output tokens", tokens(t.outputTokens)],
            ]}
          />
          <Button size="sm" className="self-start" onClick={onNarrow}>
            Show only this on the page
          </Button>
        </section>

        {subject && (
          <section aria-label="This month" className="flex flex-col gap-2">
            <SectionLabel as="h3">This month so far</SectionLabel>
            <QueryState query={month}>
              {(m) => {
                const today = m.days[new Date().toISOString().slice(8, 10)];
                return (
                  <DefinitionList
                    items={[
                      ...spendRows(periodLabel(m.month), m.total, ` · ${requests(m.total.requests)}`),
                      ...(today ? spendRows("Today", today, ` · ${requests(today.requests)}`).slice(0, 1) : ([["Today", "Nothing yet"]] as [string, string][])),
                    ]}
                  />
                );
              }}
            </QueryState>
            <p className="m-0 text-[12px] text-subtle">Calendar month and day in UTC, whatever range the page shows.</p>
          </section>
        )}

        <QueryState query={parts}>
          {(report) => (
            <>
              {others.map((other) => {
                const groups = fold(report.rows, other, hourly ? span.periods : undefined).groups.sort((a, b) => sortValue.spend(b.total) - sortValue.spend(a.total) || b.total.requests - a.total.requests);
                if (groups.length === 0) return null;
                const label = DIMENSIONS.find((d) => d.id === other)!.label;
                return (
                  <section key={other} aria-label={`By ${label.toLowerCase()}`} className="flex flex-col gap-1.5">
                    <SectionLabel as="h3">By {label.toLowerCase()}</SectionLabel>
                    <ul className="m-0 flex list-none flex-col p-0 text-[13px]">
                      {groups.slice(0, 8).map((part) => (
                        <li key={part.key} className="flex items-baseline gap-3 border-b border-line py-1.5 last:border-b-0">
                          <span className="min-w-0 flex-1 truncate">{named(part.ref).label}</span>
                          <span className="shrink-0 font-mono text-[12px] text-subtle">
                            {count(part.total.requests)} · {tokens(part.total.inputTokens + part.total.outputTokens)} tok
                          </span>
                          <span className="w-[84px] shrink-0 text-right font-mono text-[12.5px]">{spend(part.total).text}</span>
                        </li>
                      ))}
                    </ul>
                    {groups.length > 8 && <p className="m-0 text-[12px] text-subtle">And {groups.length - 8} more.</p>}
                  </section>
                );
              })}
            </>
          )}
        </QueryState>

        <section aria-label="Calls" className="flex flex-col gap-2">
          <SectionLabel as="h3">Calls, newest first</SectionLabel>
          <QueryState
            query={calls.query}
            isEmpty={() => items.length === 0 && !calls.hasNextPage && calls.gapAt === undefined}
            empty={<p className="m-0 text-[13px] text-subtle">No single calls are stored for this period. The server keeps each call for a limited time; the totals above stay.</p>}
          >
            {() => (
              <ul aria-label="Calls" className="m-0 flex list-none flex-col p-0">
                {items.map((d, i) => (
                  <Fragment key={d.id}>
                    {i === calls.gapAt && (
                      <li className="py-2">
                        <GapNotice pages={calls} noun={CALLS} />
                      </li>
                    )}
                    <li className="border-b border-line last:border-b-0">
                      <button type="button" onClick={() => onOpenDecision(d)} className="flex w-full items-center gap-3 py-2 text-left text-[13px] hover:bg-sunken">
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate">
                            {named({ task: d.task }).label} · {named({ botId: d.botId }).label}
                          </span>
                          <span className="truncate font-mono text-[12px] text-subtle">
                            {new Date(d.at).toLocaleString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} · {d.chosen.model}
                          </span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end font-mono text-[12px]">
                          <span>{callCost(d, priceOf(d))}</span>
                          <span className="text-subtle">
                            {tokens(d.inputTokens ?? 0)} / {tokens(d.outputTokens ?? 0)}
                          </span>
                        </span>
                        <Icon.ChevronRight size={14} className="shrink-0 text-subtle" />
                      </button>
                    </li>
                  </Fragment>
                ))}
                {calls.gapAt === items.length && (
                  <li className="py-2">
                    <GapNotice pages={calls} noun={CALLS} />
                  </li>
                )}
                {items.length === 0 && <li className="py-2 text-[13px] text-subtle">{searchedText(calls, CALLS)}</li>}
              </ul>
            )}
          </QueryState>
          {calls.historyError && <p role="alert" className="text-danger">{errorMessage(calls.historyError)}</p>}
          {calls.query.data && <ScanStatus pages={calls} noun={CALLS} hasItems={items.length > 0} size="sm" />}
        </section>
      </div>
    </Drawer>
  );
}

/**
 * One call's cost in the same words as the totals: "≈" for an estimate, "No
 * price" when unknown. A call stored without a cost (from before models had a
 * default price) is estimated at `price`, as the totals count it.
 */
export function callCost(d: RoutingDecision, price?: ListPrice): string {
  const input = d.inputTokens ?? 0;
  const output = d.outputTokens ?? 0;
  if (d.costUsd !== undefined) return `${d.costEstimated ? "≈ " : ""}${money(d.costUsd)}`;
  if (input + output <= 0) return "$0";
  return price ? `≈ ${money(tokenCharge(price, { input, cacheRead: d.cacheReadTokens ?? 0, cacheWrite: d.cacheWriteTokens ?? 0, output }))}` : "No price";
}

/** The price a call is charged at when it carries no cost, by the rule the totals are counted with (`callPrice`). */
export function priceOfCall(
  d: RoutingDecision,
  profiles: ReadonlyMap<string, Pick<ModelProfile, "provider" | "model" | "price">>,
  providers: readonly Pick<PublicProvider, "id" | "kind">[] = [],
): ListPrice | undefined {
  return callPrice(d.chosen, d.chosen.profileId ? profiles.get(d.chosen.profileId) : undefined, providers.find((p) => p.id === d.chosen.provider)?.kind);
}

function usePriceOf(): (d: RoutingDecision) => ListPrice | undefined {
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list });
  const profiles = useProfileMap();
  return (d) => priceOfCall(d, profiles, providers.data?.items);
}
