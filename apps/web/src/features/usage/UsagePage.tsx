import { onlineManager, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { RoutingDecision, TaskKind, UsageCounters, UsageDimension, UsageReport, UsageRow } from "@botyard/core";
import { api, errorMessage, type UsageQuery } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Card, EmptyState, ErrorState, Icon, Input, ListSkeleton, PageHeader, Select, Table } from "../../ui/index.ts";
import { UsageIcon } from "../../ui/modelIcons.tsx";
import { TASKS, tokens } from "../models/logic.ts";
import { DecisionDrawer } from "../routing/DecisionDrawer.tsx";
import { DIMENSIONS, RANGES, ZERO, add, assignSlots, comparableReport, count, filterOf, fold, metricValue, money, periodLabel, refOf, sortValue, spanOf, spend, spendNotes, type Group, type Metric, type SortKey, type UsageFilters, type UsageSearch } from "./logic.ts";
import { nameLists, useNames, useProfileMap, type Named } from "./names.ts";
import { UsageChart, seriesColor, type ChartSeries } from "./UsageChart.tsx";
import { UsageDrawer } from "./UsageDrawer.tsx";
import "./usage.css";
import { formatTime } from "../../lib/time.ts";

/** Re-renders when the UTC hour changes, so "the last 24 hours" does not stand still on an open page. */
function useHour(): number {
  const [hour, setHour] = useState(() => Math.floor(Date.now() / 3_600_000));
  useEffect(() => {
    const timer = setInterval(() => setHour(Math.floor(Date.now() / 3_600_000)), 60_000);
    return () => clearInterval(timer);
  }, []);
  return hour;
}

function Segmented<K extends string>({ label, value, options, onChange }: { label: string; value: K; options: readonly { id: K; label: string }[]; onChange: (value: K) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex max-w-full overflow-x-auto rounded-control border border-line bg-surface p-0.5">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          role="radio"
          aria-checked={value === option.id}
          onClick={() => onChange(option.id)}
          className={cn("h-7 shrink-0 rounded-[6px] px-2.5 text-[12.5px] font-medium touch-target", value === option.id ? "bg-sunken text-ink" : "text-subtle hover:text-ink")}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** After narrowing the page to one value of a dimension, what to split by next. */
const NEXT_SPLIT: Record<UsageDimension, UsageDimension> = { user: "bot", bot: "model", model: "task", provider: "model", task: "bot" };

/**
 * /usage (admin only): what the workspace's model calls added up to. Spend,
 * tokens and requests over a chosen range, split by person, bot, model, task
 * or provider, with the same figures in a table and the calls behind each row.
 * Figures only; message text never reaches this page.
 *
 * The range, the split, the filters and the open row live in the address
 * (`search`), so a view can be linked to and Back undoes a change.
 */
export function UsagePage({ search, onSearch }: { search: UsageSearch; onSearch: (next: UsageSearch) => void }) {
  const { range, by: dimension, open: openKey, ...filters } = search;
  const setFilters = (next: UsageFilters) => onSearch({ range, by: dimension, ...next });
  const setOpenKey = (open: string | null) => onSearch({ range, by: dimension, ...filters, ...(open !== null ? { open } : {}) });
  const [decision, setDecision] = useState<RoutingDecision | null>(null);
  const hour = useHour();
  const span = useMemo(() => spanOf(range, Date.now()), [range, hour]);
  const each = RANGES.find((r) => r.id === range)!.each;
  const named = useNames();
  const profiles = useProfileMap();
  const bots = useQuery(nameLists.bots);

  const query: UsageQuery = { from: span.from, to: span.to, bucket: span.bucket, by: [dimension], ...filters };
  const report = useQuery({ queryKey: qk.usage.report(query), queryFn: () => api.usage.report(query), placeholderData: (previous) => comparableReport(previous, span.bucket, dimension) });
  // Every person, bot, model and task with calls in the range: the choices the filters offer.
  const facetQuery: UsageQuery = { from: span.from, to: span.to, bucket: "all", by: ["user", "bot", "model", "task"] };
  const facets = useQuery({ queryKey: qk.usage.report(facetQuery), queryFn: () => api.usage.report(facetQuery), placeholderData: (previous) => previous });

  // Rows counted in other periods or split another way are never folded into this view.
  const rows = report.data && comparableReport(report.data, span.bucket, dimension)?.rows;
  const folded = useMemo(() => fold(rows ?? [], dimension, span.periods), [rows, dimension, span]);
  // A series keeps its colour while it stays on screen, whatever the filters do.
  const memory = useRef(new Map<UsageDimension, Map<string, number>>());
  const slots = useMemo(() => {
    let taken = memory.current.get(dimension);
    if (!taken) memory.current.set(dimension, (taken = new Map()));
    return assignSlots(folded.groups, folded.total, taken);
  }, [folded, dimension]);

  // On the previous view's figures a row's details would be that view's under this view's range: they wait for this one.
  const open = openKey === undefined || report.isPlaceholderData ? undefined : folded.groups.find((group) => group.key === openKey);
  const set = (patch: UsageFilters) => {
    const next = { ...filters, ...patch };
    for (const key of Object.keys(next) as (keyof UsageFilters)[]) if (next[key] === undefined) delete next[key];
    setFilters(next);
  };
  const since = report.data?.since;

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader title="Usage" subtitle="Approximate cost of every model call. Days and hours are counted in UTC; call times are in your time zone." />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-5 p-4 shell:p-6">
          <section aria-label="Range and filters" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <Segmented label="Range" value={range} options={RANGES} onChange={(next) => onSearch({ ...search, range: next })} />
              <span className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-[12.5px] text-subtle">Split by</span>
                <Segmented label="Split by" value={dimension} options={DIMENSIONS} onChange={(next) => onSearch({ range, by: next, ...filters })} />
              </span>
            </div>
            <FilterBar filters={filters} set={set} clear={() => setFilters({})} facets={facets.data?.rows ?? []} named={named} />
          </section>

          <ReportState report={report} shown={rows !== undefined}>
            {() => (
              <div className={cn("flex flex-col gap-5 transition-opacity", report.isPlaceholderData && "opacity-60")}>
                <Charts folded={folded} slots={slots} periods={span.periods} dimension={dimension} each={each} named={named} />
                {since !== undefined && since > span.since && (
                  <p className="m-0 text-[12.5px] text-subtle">
                    Usage is counted from {periodLabel(new Date(since).toISOString().slice(0, 10), true)}. Calls made before that are not in these figures.
                  </p>
                )}
                <Breakdown folded={folded} slots={slots} dimension={dimension} named={named} onOpen={setOpenKey} />
                <p className="m-0 max-w-[80ch] text-[12.5px] text-subtle">
                  ≈ marks an amount worked out from a price per token rather than reported by the provider: the provider's published API price, or your own where a{" "}
                  <Link to="/models/profiles">model profile</Link> sets one. It knows nothing of discounts or other billing tiers. A model with neither shows "No price": its tokens are counted, its cost
                  is not known and is left out of every total. Requests count every model call, so one answer that uses tools is several.
                </p>
              </div>
            )}
          </ReportState>
        </div>
      </div>
      {decision ? (
        <DecisionDrawer decision={decision} bot={bots.data?.items.find((bot) => bot.id === decision.botId)} profiles={profiles} onClose={() => setDecision(null)} />
      ) : (
        open && (
          <UsageDrawer
            group={open}
            dimension={dimension}
            span={span}
            rangeLabel={RANGES.find((r) => r.id === range)!.label}
            filters={filters}
            named={named}
            onClose={() => setOpenKey(null)}
            onOpenDecision={setDecision}
            onNarrow={() => onSearch({ range, by: NEXT_SPLIT[dimension], ...filters, ...filterOf(open.ref) })}
          />
        )
      )}
    </main>
  );
}

const loadedAt = (ms: number) => formatTime(ms);

function Notice({ tone = "info", children, action }: { tone?: "info" | "alert"; children: ReactNode; action?: ReactNode }) {
  return (
    <div role={tone === "alert" ? "alert" : "status"} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-control border border-line bg-sunken px-3 py-2 text-[12.5px] text-subtle">
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

/**
 * The report's state, said in words. Figures are drawn only when they are this
 * view's (or the previous view's while this one loads, said so). A query that
 * cannot run offline never turns into "No calls": it says it is waiting for the connection.
 */
/** Whether TanStack Query thinks the device is online: the same signal that pauses and resumes queries. */
function useOnline(): boolean {
  return useSyncExternalStore(
    (listener) => onlineManager.subscribe(listener),
    () => onlineManager.isOnline(),
  );
}

function ReportState({ report, shown, children }: { report: UseQueryResult<UsageReport>; shown: boolean; children: () => ReactNode }) {
  const online = useOnline();
  // A retry can also wait while the tab is in the background ("paused" while online): that is still loading.
  const retrying = report.isFetching && report.failureCount > 0;
  const failed = report.error && !report.isFetching;

  if (!shown || (report.isPlaceholderData && !online)) {
    if (!online) {
      return (
        <Card role="status">
          <EmptyState icon={<UsageIcon />} title="You are offline">
            The figures for this view load when the connection is back.
          </EmptyState>
        </Card>
      );
    }
    if (failed) return <ErrorState message={errorMessage(report.error)} onRetry={() => void report.refetch()} />;
    return (
      <div className="flex flex-col gap-2">
        {retrying && <Notice>Could not load the figures yet. Trying again.</Notice>}
        <ListSkeleton label="Loading usage" />
      </div>
    );
  }

  let notice: ReactNode = null;
  if (report.isPlaceholderData) {
    notice = <Notice>{retrying ? "Could not load this view yet. Trying again. The figures below are from the previous view." : "Loading this view. The figures below are from the previous view."}</Notice>;
  } else if (!online) {
    // Before any refresh error: offline, "Try again" could not do anything.
    notice = <Notice>You are offline. These figures were loaded at {loadedAt(report.dataUpdatedAt)} and may be out of date.</Notice>;
  } else if (failed) {
    notice = (
      <Notice
        tone="alert"
        action={
          <Button size="sm" icon={<Icon.Retry size={14} />} onClick={() => void report.refetch()}>
            Try again
          </Button>
        }
      >
        Could not refresh: {errorMessage(report.error)} These figures were loaded at {loadedAt(report.dataUpdatedAt)}.
      </Notice>
    );
  } else if (retrying) {
    notice = <Notice>Could not refresh the figures yet. Trying again.</Notice>;
  }
  return (
    <div aria-busy={report.isPlaceholderData || undefined} className="flex flex-col gap-3">
      {notice}
      {children()}
    </div>
  );
}

function FilterBar({ filters, set, clear, facets, named }: { filters: UsageFilters; set: (patch: UsageFilters) => void; clear: () => void; facets: readonly UsageRow[]; named: (ref: Group["ref"]) => Named }) {
  const options = (dimension: UsageDimension) =>
    fold(facets, dimension).groups.map((group) => ({ key: group.key, ref: group.ref, label: named(group.ref).label })).sort((a, b) => a.label.localeCompare(b.label));
  const people = options("user");
  const bots = options("bot");
  const models = options("model");
  const model = filters.model !== undefined ? refOf("model", filters).key : "";
  return (
    <div className="grid grid-cols-2 gap-2 shell:grid-cols-[repeat(4,minmax(0,1fr))_auto]">
      <Select aria-label="Filter by person" value={filters.userId ?? ""} onChange={(e) => set({ userId: e.target.value || undefined })}>
        <option value="">Everyone</option>
        {people.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label}
          </option>
        ))}
      </Select>
      <Select aria-label="Filter by bot" value={filters.botId ?? ""} onChange={(e) => set({ botId: e.target.value || undefined })}>
        <option value="">All bots</option>
        {bots.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by model"
        value={model}
        onChange={(e) => {
          const picked = models.find((o) => o.key === e.target.value);
          set({ provider: picked?.ref.provider, model: picked?.ref.model });
        }}
      >
        <option value="">All models</option>
        {models.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label}
          </option>
        ))}
      </Select>
      <Select aria-label="Filter by task" value={filters.task ?? ""} onChange={(e) => set({ task: (e.target.value || undefined) as TaskKind | undefined })}>
        <option value="">All tasks</option>
        {TASKS.map((task) => (
          <option key={task} value={task}>
            {named({ task }).label}
          </option>
        ))}
      </Select>
      {Object.keys(filters).length > 0 && (
        <button type="button" onClick={clear} className="h-9 justify-self-start rounded-control px-2 text-[13px] font-medium text-accent hover:underline max-shell:col-span-2">
          Clear filters{filters.provider !== undefined && filters.model === undefined ? ` (${named({ provider: filters.provider }).label})` : ""}
        </button>
      )}
    </div>
  );
}

interface ChartsProps {
  folded: ReturnType<typeof fold>;
  slots: ReadonlyMap<string, number>;
  periods: readonly string[];
  dimension: UsageDimension;
  each: string;
  named: (ref: Group["ref"]) => Named;
}

const OTHER = "\u0000other";

function Charts({ folded, slots, periods, dimension, each, named }: ChartsProps) {
  const { groups, total } = folded;
  const dimensionLabel = DIMENSIONS.find((d) => d.id === dimension)!.label.toLowerCase();
  const rest = groups.filter((group) => !slots.has(group.key));
  const series: ChartSeries[] = [
    ...groups.filter((group) => slots.has(group.key)).sort((a, b) => slots.get(a.key)! - slots.get(b.key)!).map((group) => ({ key: group.key, label: named(group.ref).label, slot: slots.get(group.key)! })),
    ...(rest.length ? [{ key: OTHER, label: `Other (${rest.length})`, slot: "other" as const }] : []),
  ];
  const byKey = new Map(groups.map((group) => [group.key, group]));
  const value = (metric: Metric) => (key: string, period: string) => {
    const of = (group: Group) => metricValue[metric](group.byPeriod.get(period) ?? ZERO);
    return key === OTHER ? rest.reduce((sum, group) => sum + of(group), 0) : of(byKey.get(key)!);
  };
  const cost = spend(total);
  const cached = total.cacheReadTokens;
  // A metric can be zero where calls were made (a free model; a call that failed before any token).
  const callsIn = (period?: string) => groups.reduce((sum, group) => sum + (period === undefined ? group.total : (group.byPeriod.get(period) ?? ZERO)).requests, 0);
  const zero = (whole: string, one: (period: string) => string) => (period?: string) => (callsIn(period) === 0 ? (period === undefined ? "No calls in this period" : "No calls") : period === undefined ? whole : one(period));
  const unpricedIn = (period: string) => groups.some((group) => (group.byPeriod.get(period)?.unpricedRequests ?? 0) > 0);

  return (
    <section aria-label="Usage over time" className="flex flex-col gap-3">
      {series.length > 1 && (
        <ul aria-label={`Colours by ${dimensionLabel}`} className="usage-viz m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[12.5px]">
          {series.map((s) => (
            <li key={s.key} className="flex min-w-0 items-center gap-1.5">
              <span aria-hidden="true" className="size-2.5 shrink-0 rounded-[2px]" style={{ background: seriesColor(s.slot) }} />
              <span className="truncate">{s.label}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-1 gap-3 wide:grid-cols-3">
        <MetricCard title="Spend" value={cost.text} notes={spendNotes(total)}>
          {total.costUsd === 0 && total.unpricedRequests > 0 ? (
            // Nothing to draw: an empty chart would read as "nothing was spent".
            <p className="m-0 flex h-[120px] items-center rounded-control bg-sunken px-4 text-[12.5px] text-subtle">
              <span>
                Nothing in this view has a known cost: no price was on record when these calls were made. Give the models a price on their <Link to="/models/profiles">profiles</Link> and later calls are estimated; past calls keep no cost.
              </span>
            </p>
          ) : (
            <UsageChart label={`Spend per ${each} by ${dimensionLabel}`} periods={periods} series={series} value={value("spend")} format={money} zero={zero("Calls in this period cost nothing", (period) => (unpricedIn(period) ? "No price" : "$0"))} />
          )}
        </MetricCard>
        <MetricCard
          title="Tokens"
          value={tokens(total.inputTokens + total.outputTokens)}
          notes={[`${tokens(total.inputTokens)} in, ${tokens(total.outputTokens)} out.${cached > 0 ? ` ${tokens(cached)} of the input was read from a provider's cache.` : ""}`]}
        >
          <UsageChart label={`Tokens per ${each} by ${dimensionLabel}`} periods={periods} series={series} value={value("tokens")} format={tokens} zero={zero("No tokens counted in this period", () => "No tokens")} />
        </MetricCard>
        <MetricCard title="Requests" value={count(total.requests)} notes={[total.failed > 0 ? `${count(total.failed)} got no answer from any model.` : "Model calls, including titles, routing and other background work."]}>
          <UsageChart label={`Requests per ${each} by ${dimensionLabel}`} periods={periods} series={series} value={value("requests")} format={tokens} />
        </MetricCard>
      </div>
    </section>
  );
}

function MetricCard({ title, value, notes, children }: { title: string; value: string; notes: string[]; children: ReactNode }) {
  return (
    <Card className="flex min-w-0 flex-col gap-3 p-4">
      <div className="flex flex-col gap-0.5">
        <h2 className="m-0 label-caps">{title}</h2>
        <span className="font-display text-[26px] font-semibold leading-tight">{value}</span>
        <div className="text-[12px] leading-[17px] text-subtle">
          {notes.map((note) => (
            <p key={note} className="m-0">
              {note}
            </p>
          ))}
        </div>
      </div>
      {/* Cards in a row are as tall as the tallest; the charts line up along the bottom. */}
      <div className="mt-auto">{children}</div>
    </Card>
  );
}

const COLUMNS: { key: SortKey; label: string; className?: string }[] = [
  { key: "requests", label: "Requests" },
  { key: "input", label: "Input", className: "max-shell:hidden" },
  { key: "cached", label: "Cached", className: "max-shell:hidden" },
  { key: "output", label: "Output", className: "max-shell:hidden" },
  { key: "spend", label: "Spend" },
];

function SpendCell({ counters }: { counters: UsageCounters }) {
  const s = spend(counters);
  return (
    <span className="flex flex-col items-end">
      <span className={cn("whitespace-nowrap font-mono", s.text === "No price" && "font-sans text-subtle")}>{s.text}</span>
      {s.note && <span className="text-[11.5px] text-subtle shell:whitespace-nowrap">{s.note}</span>}
    </span>
  );
}

function Breakdown({ folded, slots, dimension, named, onOpen }: { folded: ReturnType<typeof fold>; slots: ReadonlyMap<string, number>; dimension: UsageDimension; named: (ref: Group["ref"]) => Named; onOpen: (key: string) => void }) {
  const [sort, setSort] = useState<{ key: SortKey; down: boolean }>({ key: "spend", down: true });
  const [text, setText] = useState("");
  const label = DIMENSIONS.find((d) => d.id === dimension)!.label;
  const rows = useMemo(() => {
    const wanted = text.trim().toLowerCase();
    const all = folded.groups.map((group) => ({ group, name: named(group.ref) })).filter(({ name }) => !wanted || `${name.label} ${name.sub ?? ""}`.toLowerCase().includes(wanted));
    all.sort((a, b) => {
      const order = sort.key === "name" ? b.name.label.localeCompare(a.name.label) : sortValue[sort.key](a.group.total) - sortValue[sort.key](b.group.total);
      return (sort.down ? -order : order) || a.name.label.localeCompare(b.name.label);
    });
    return all;
  }, [folded, named, sort, text]);
  const shown = rows.reduce((sum, row) => add(sum, row.group.total), ZERO);
  const header = (key: SortKey, title: string, className?: string) => (
    <th key={key} aria-sort={sort.key === key ? (sort.down ? "descending" : "ascending") : "none"} className={cn(key !== "name" && "!text-right", className)}>
      <button type="button" onClick={() => setSort({ key, down: sort.key === key ? !sort.down : key !== "name" })} className="label-caps inline-flex items-center gap-1 hover:text-ink">
        {title}
        <span aria-hidden="true" className={cn("text-[10px]", sort.key !== key && "invisible")}>
          {sort.down ? "▼" : "▲"}
        </span>
      </button>
    </th>
  );

  return (
    <section aria-labelledby="usage-breakdown" className="usage-viz flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="usage-breakdown" className="m-0 label-caps">
          By {label.toLowerCase()}
        </h2>
        <Input aria-label={`Find a ${label.toLowerCase()}`} placeholder={`Find a ${label.toLowerCase()}`} value={text} onChange={(e) => setText(e.target.value)} className="w-full shell:w-[240px]" />
      </div>
      {rows.length === 0 ? (
        <Card>
          <EmptyState icon={<UsageIcon />} title={folded.groups.length ? "Nothing matches" : "No calls in this period"}>
            {folded.groups.length ? "Try a shorter name." : "Every model call a bot makes is counted here as it happens. Try a longer range or fewer filters."}
          </EmptyState>
        </Card>
      ) : (
        <Table aria-label={`Usage by ${label.toLowerCase()}`}>
          <thead>
            <tr>
              {header("name", label)}
              {COLUMNS.map((column) => header(column.key, column.label, column.className))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ group, name }) => (
              <tr key={group.key} className="cursor-pointer hover:bg-sunken" onClick={() => onOpen(group.key)}>
                <td className="max-w-[38vw] shell:max-w-[320px]">
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span aria-hidden="true" className="size-2.5 shrink-0 rounded-[2px]" style={{ background: seriesColor(slots.get(group.key) ?? "other") }} />
                    <span className="flex min-w-0 flex-col">
                      <button type="button" className="truncate text-left font-medium text-ink hover:underline" aria-label={`Details for ${name.label}`} onClick={(e) => (e.stopPropagation(), onOpen(group.key))}>
                        {name.label}
                      </button>
                      {name.sub && <span className={cn("truncate text-[12px] text-subtle", name.mono && "font-mono")}>{name.sub}</span>}
                    </span>
                  </span>
                </td>
                <td className="text-right font-mono">
                  {count(group.total.requests)}
                  <span className="block text-[11.5px] text-subtle shell:hidden">{tokens(group.total.inputTokens + group.total.outputTokens)} tok</span>
                </td>
                <td className="text-right font-mono max-shell:hidden">{tokens(group.total.inputTokens)}</td>
                <td className="text-right font-mono max-shell:hidden">{group.total.cacheReadTokens ? tokens(group.total.cacheReadTokens) : <span className="text-subtle">—</span>}</td>
                <td className="text-right font-mono max-shell:hidden">{tokens(group.total.outputTokens)}</td>
                <td className="text-right">
                  <SpendCell counters={group.total} />
                </td>
              </tr>
            ))}
          </tbody>
          {rows.length > 1 && (
            <tfoot>
              <tr className="[&_td]:border-b-0 [&_td]:border-t [&_td]:font-medium">
                <td>Total{rows.length < folded.groups.length ? ` of ${rows.length} shown` : ""}</td>
                <td className="text-right font-mono">{count(shown.requests)}</td>
                <td className="text-right font-mono max-shell:hidden">{tokens(shown.inputTokens)}</td>
                <td className="text-right font-mono max-shell:hidden">{shown.cacheReadTokens ? tokens(shown.cacheReadTokens) : "—"}</td>
                <td className="text-right font-mono max-shell:hidden">{tokens(shown.outputTokens)}</td>
                <td className="text-right">
                  <SpendCell counters={shown} />
                </td>
              </tr>
            </tfoot>
          )}
        </Table>
      )}
    </section>
  );
}
