import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useMemo, useState, type ReactNode } from "react";
import type { Bot, ComplexityTier, ModelProfile, RoutingDecision, TaskKind } from "@botyard/core";
import { COMPLEXITY_ORDER } from "@botyard/core/rules";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { shortWhen } from "../../lib/format.ts";
import { useDecisionPages } from "./useDecisionPages.ts";
import { qk } from "../../lib/queryKeys.ts";
import { BotAvatar, Button, Card, EmptyState, Mono, PageHeader, Pill, QueryState, Select, Table } from "../../ui/index.ts";
import { RoutingIcon } from "../../ui/modelIcons.tsx";
import { useProfileMap } from "../models/hooks.ts";
import { COMPLEXITY_LABEL, TASKS, TASK_INFO, tokens } from "../models/logic.ts";
import { botLabel, countersOf, summaryCost, useCallCost, type RoutingTotals } from "./cost.ts";
import { BackToModels } from "../models/ModelsLayout.tsx";
import { choiceLabel } from "../models/PreviewPanel.tsx";
import { nameLists } from "../usage/names.ts";
import { DecisionDrawer } from "./DecisionDrawer.tsx";
import { GapNotice, ScanStatus, searchedText } from "./PagingStatus.tsx";

export const DAY_CHOICES = [1, 7, 30] as const;
export const PAGE_SIZE = 50;
const DECISIONS = { one: "decision", many: "decisions" };

export interface DecisionFilters {
  botId?: string;
  tier?: ComplexityTier;
  task?: TaskKind;
  profileId?: string;
}

/** /routing (admin only): how turns were routed. Metadata only; message text never reaches this page. */
export function RoutingPage() {
  const [days, setDays] = useState<(typeof DAY_CHOICES)[number]>(7);
  const [filters, setFilters] = useState<DecisionFilters>({});
  const [open, setOpen] = useState<RoutingDecision | null>(null);
  const profiles = useProfileMap();
  const bots = useQuery(nameLists.bots);
  const botMap = useMemo(() => new Map((bots.data?.items ?? []).map((b) => [b.id, b])), [bots.data]);
  const summary = useQuery({ queryKey: qk.routing.summary(days), queryFn: () => api.routing.summary(days) });

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <PageHeader
        leading={<BackToModels />}
        title="Routing log"
        subtitle="Which model answered each turn, and why. Message text is never shown here."
        actions={
          <Link to="/models/profiles" className="hidden text-[13px] font-medium wide:inline">
            Model profiles
          </Link>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-6 p-4 shell:p-6">
          <section aria-labelledby="routing-summary" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="routing-summary" className="m-0 label-caps">
                Summary
              </h2>
              <div role="radiogroup" aria-label="Period" className="inline-flex rounded-control border border-line bg-surface p-0.5">
                {DAY_CHOICES.map((d) => (
                  <button
                    key={d}
                    type="button"
                    role="radio"
                    aria-checked={days === d}
                    onClick={() => setDays(d)}
                    className={cn("h-7 rounded-[6px] px-2.5 text-[12.5px] font-medium touch-target", days === d ? "bg-sunken text-ink" : "text-subtle hover:text-ink")}
                  >
                    {d === 1 ? "24 hours" : `${d} days`}
                  </button>
                ))}
              </div>
            </div>
            <QueryState query={summary}>{(s) => <SummaryView summary={s} profiles={profiles} />}</QueryState>
          </section>
          <DecisionsSection filters={filters} setFilters={setFilters} bots={bots.data?.items ?? []} botMap={botMap} botList={bots} profiles={profiles} onOpen={setOpen} />
        </div>
      </div>
      {open && <DecisionDrawer decision={open} bot={botMap.get(open.botId)} profiles={profiles} onClose={() => setOpen(null)} />}
    </main>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card className="flex flex-col gap-0.5 px-4 py-3">
      <span className="text-[12px] text-subtle">{label}</span>
      <span className="font-display text-[22px] font-semibold leading-tight">{value}</span>
      {hint && <span className="text-[12px] text-subtle">{hint}</span>}
    </Card>
  );
}

const tierBar: Record<ComplexityTier, string> = { simple: "bg-idle/40", standard: "bg-accent/55", complex: "bg-accent" };
const share = (n: number, total: number) => (total ? Math.round((n / total) * 100) : 0);

/** "Nov 27, 00:05 – Nov 28, 00:05 UTC": the rolling window the figures cover, in the reader's time zone. */
function windowText(from: number, to: number): string {
  const f = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" }).formatToParts(to).find((p) => p.type === "timeZoneName")?.value;
  return `${f.format(from)} – ${f.format(to)}${zone ? ` ${zone}` : ""}`;
}

export function SummaryView({ summary, profiles }: { summary: RoutingTotals; profiles: ReadonlyMap<string, ModelProfile> }) {
  const totalTiers = COMPLEXITY_ORDER.reduce((n, t) => n + (summary.byTier[t] ?? 0), 0);
  const total = countersOf(summary.byModel);
  const cost = summaryCost(summary.byModel);
  const models = [...summary.byModel].sort((a, b) => b.decisions - a.decisions);
  const atLeast = summary.limited ? "+" : "";
  const period = summary.days === 1 ? "24 hours" : `${summary.days} days`;
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-[12.5px] text-subtle">
        {summary.from !== undefined && summary.to !== undefined
          ? `The last ${period}, to the minute: ${windowText(summary.from, summary.to)}. Usage counts whole UTC hours, so calls near either end can fall in one period and not the other.`
          : `The last ${period}.`}
      </p>
      {summary.limited && (
        <p role="status" className="m-0 rounded-control bg-sunken px-3 py-2 text-[12.5px]">
          Partial: only the newest {summary.decisions.toLocaleString()} calls of this period were read, so every figure here is a lower bound. Choose a shorter period for exact totals.
        </p>
      )}
      <div className="grid grid-cols-2 gap-2 shell:grid-cols-4">
        <Stat label="Decisions" value={`${summary.decisions.toLocaleString()}${atLeast}`} hint={summary.turns !== undefined ? `Model calls, in ${summary.turns.toLocaleString()}${atLeast} answered turns` : "Model calls"} />
        <Stat
          label="Cost"
          value={`${cost.text}${atLeast && cost.text.includes("$") ? atLeast : ""}`}
          hint={[cost.note, `${tokens(total.inputTokens)} in · ${tokens(total.outputTokens)} out`].filter(Boolean).join(" · ")}
        />
        <Stat label="Fallbacks" value={`${summary.fallbacks.toLocaleString()}${atLeast}`} hint="Calls that needed a second model" />
        <Stat label="Escalations" value={`${summary.escalations.toLocaleString()}${atLeast}`} hint="Turns that stepped up a tier" />
      </div>
      <Card className="flex flex-col gap-2.5 p-4">
        <span className="text-[13px] font-medium">Turns per complexity tier</span>
        {totalTiers === 0 ? (
          <p className="m-0 text-[13px] text-subtle">No scored turns in this period.</p>
        ) : (
          <>
            <div className="flex h-3 w-full overflow-hidden rounded-full border border-line" role="img" aria-label={COMPLEXITY_ORDER.map((t) => `${COMPLEXITY_LABEL[t]} ${share(summary.byTier[t] ?? 0, totalTiers)}%`).join(", ")}>
              {COMPLEXITY_ORDER.map((t) => (summary.byTier[t] ? <span key={t} className={tierBar[t]} style={{ width: `${(summary.byTier[t] / totalTiers) * 100}%` }} /> : null))}
            </div>
            <ul className="m-0 flex list-none flex-wrap gap-x-5 gap-y-1 p-0 text-[13px]">
              {COMPLEXITY_ORDER.map((t) => (
                <li key={t} className="flex items-center gap-1.5">
                  <span aria-hidden="true" className={cn("size-2.5 rounded-sm", tierBar[t])} />
                  {COMPLEXITY_LABEL[t]}
                  <span className="font-mono text-subtle">
                    {(summary.byTier[t] ?? 0).toLocaleString()} · {share(summary.byTier[t] ?? 0, totalTiers)}%
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
      {models.length > 0 && (
        <Table aria-label="Decisions per model">
          <thead>
            <tr>
              <th>Model</th>
              <th className="!text-right">Decisions</th>
              <th className="!text-right max-shell:hidden">Share</th>
              <th className="!text-right max-shell:hidden">Tokens in / out</th>
              <th className="!text-right">Cost</th>
            </tr>
          </thead>
          <tbody>
            {models.map((m) => {
              const c = summaryCost([m]);
              return (
              <tr key={`${m.provider}/${m.model}`}>
                <td>
                  <div className="flex min-w-0 flex-col">
                    <span className="font-medium whitespace-nowrap">{choiceLabel(m, profiles)}</span>
                    <Mono className="truncate text-[12px] text-subtle">{m.model}</Mono>
                  </div>
                </td>
                <td className="text-right font-mono">{m.decisions.toLocaleString()}</td>
                <td className="text-right font-mono max-shell:hidden">{share(m.decisions, summary.decisions)}%</td>
                <td className="whitespace-nowrap text-right font-mono max-shell:hidden">
                  {tokens(m.inputTokens)} / {tokens(m.outputTokens)}
                </td>
                <td className="whitespace-nowrap text-right font-mono" title={c.note}>
                  {c.text}
                  {c.note && <span className="block text-[11.5px] text-subtle">{c.note}</span>}
                </td>
              </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </div>
  );
}

interface SectionProps {
  filters: DecisionFilters;
  setFilters: (f: DecisionFilters) => void;
  bots: Bot[];
  botMap: ReadonlyMap<string, Bot>;
  botList: BotList;
  profiles: ReadonlyMap<string, ModelProfile>;
  onOpen: (d: RoutingDecision) => void;
}
type BotList = Parameters<typeof botLabel>[1];

function DecisionsSection({ filters, setFilters, bots, botMap, botList, profiles, onOpen }: SectionProps) {
  const decisions = useDecisionPages(qk.routing.decisions(filters), { ...filters, limit: PAGE_SIZE });
  const set = <K extends keyof DecisionFilters>(k: K, v: string) => setFilters({ ...filters, [k]: v || undefined });
  const { items } = decisions;
  const filtered = Object.values(filters).some(Boolean);

  return (
    <section aria-labelledby="routing-decisions" className="flex flex-col gap-3">
      <h2 id="routing-decisions" className="m-0 label-caps">
        Decisions
      </h2>
      <div className="grid grid-cols-2 gap-2 shell:grid-cols-4">
        <Select aria-label="Filter by bot" value={filters.botId ?? ""} onChange={(e) => set("botId", e.target.value)}>
          <option value="">All bots</option>
          {bots.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Filter by tier" value={filters.tier ?? ""} onChange={(e) => set("tier", e.target.value)}>
          <option value="">All tiers</option>
          {COMPLEXITY_ORDER.map((t) => (
            <option key={t} value={t}>
              {COMPLEXITY_LABEL[t]}
            </option>
          ))}
        </Select>
        <Select aria-label="Filter by task" value={filters.task ?? ""} onChange={(e) => set("task", e.target.value)}>
          <option value="">All tasks</option>
          {TASKS.map((t) => (
            <option key={t} value={t}>
              {TASK_INFO[t].label}
            </option>
          ))}
        </Select>
        <Select aria-label="Filter by model profile" value={filters.profileId ?? ""} onChange={(e) => set("profileId", e.target.value)}>
          <option value="">All models</option>
          {[...profiles.values()].map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </Select>
      </div>
      <QueryState
        query={decisions.query}
        isEmpty={() => items.length === 0 && !decisions.hasNextPage && decisions.gapAt === undefined}
        empty={
          <Card>
            <EmptyState icon={<RoutingIcon />} title={filtered ? "No decisions match" : "No decisions yet"}>
              {filtered ? "Try fewer filters." : "Each model call bots make is logged here, with why it went to that model."}
            </EmptyState>
          </Card>
        }
      >
        {() =>
          items.length === 0 ? (
            <>
              {decisions.gapAt !== undefined && <GapNotice pages={decisions} noun={DECISIONS} />}
              <Card>
                <EmptyState icon={<RoutingIcon />} title={decisions.hasNextPage || decisions.gapAt !== undefined ? "No matches found yet" : "No decisions match"}>
                  {searchedText(decisions, DECISIONS)}
                </EmptyState>
              </Card>
            </>
          ) : (
            <DecisionsTable items={items} botMap={botMap} botList={botList} profiles={profiles} onOpen={onOpen} gapAt={decisions.gapAt} gap={<GapNotice pages={decisions} noun={DECISIONS} />} />
          )
        }
      </QueryState>
      {decisions.historyError && <p role="alert" className="text-danger">{errorMessage(decisions.historyError)}</p>}
      {decisions.query.data && <ScanStatus pages={decisions} noun={DECISIONS} hasItems={items.length > 0} />}
    </section>
  );
}

function attemptsText(d: RoutingDecision): string | undefined {
  if (d.attempts.length <= 1) return undefined;
  const failures = d.attempts.filter((a) => !a.ok && a.error).map((a) => a.error!.replace(/_/g, " "));
  return `${d.attempts.length} tries${failures.length ? ` · ${[...new Set(failures)].join(", ")}` : ""}`;
}

function DecisionsTable({
  items,
  botMap,
  botList,
  profiles,
  onOpen,
  gapAt,
  gap,
}: {
  items: RoutingDecision[];
  botMap: ReadonlyMap<string, Bot>;
  botList: BotList;
  profiles: ReadonlyMap<string, ModelProfile>;
  onOpen: (d: RoutingDecision) => void;
  /** Index of the first row below a gap of decisions that are not loaded. */
  gapAt?: number;
  gap?: ReactNode;
}) {
  const costOf = useCallCost();
  return (
    <>
      <div className="hidden shell:block">
        <Table aria-label="Routing decisions">
          <thead>
            <tr>
              <th>Time</th>
              <th>Bot</th>
              <th>Task</th>
              <th>Tier</th>
              <th>Model</th>
              <th>Attempts</th>
              <th className="!text-right">Tokens</th>
              <th className="!text-right">Cost</th>
            </tr>
          </thead>
          <tbody>
            {items.map((d, i) => {
              const bot = botMap.get(d.botId);
              const tries = attemptsText(d);
              return (
                <Fragment key={d.id}>
                  {i === gapAt && (
                    <tr>
                      <td colSpan={8}>{gap}</td>
                    </tr>
                  )}
                  <tr className="cursor-pointer hover:bg-sunken" onClick={() => onOpen(d)}>
                    <td className="whitespace-nowrap">
                      <button type="button" className="font-mono text-[12.5px] text-ink hover:underline" aria-label={`Open the decision from ${new Date(d.at).toLocaleString()}`} onClick={(e) => (e.stopPropagation(), onOpen(d))}>
                        {shortWhen(d.at)}
                      </button>
                    </td>
                    <td>
                      <span className="flex items-center gap-2">
                        {bot && <BotAvatar color={bot.color} glyph={bot.glyph} size="sm" />}
                        <span className="truncate">{botLabel(d.botId, botList)}</span>
                      </span>
                    </td>
                    <td>{TASK_INFO[d.task]?.label ?? d.task}</td>
                    <td className="whitespace-nowrap">
                      <TierCell d={d} />
                    </td>
                    <td className="max-w-[240px]">
                      <div className="flex min-w-0 flex-col">
                        <span className="truncate">{choiceLabel(d.chosen, profiles)}</span>
                        <Mono className="truncate text-[12px] text-subtle">{d.chosen.model}</Mono>
                      </div>
                    </td>
                    <td className={cn("text-[12.5px]", tries ? "text-ink" : "text-subtle")}>{tries ?? "1"}</td>
                    <td className="whitespace-nowrap text-right font-mono text-[12.5px]">
                      {d.inputTokens !== undefined || d.outputTokens !== undefined ? `${tokens(d.inputTokens ?? 0)} / ${tokens(d.outputTokens ?? 0)}` : "—"}
                    </td>
                    <td className="whitespace-nowrap text-right font-mono text-[12.5px]">{costOf(d)}</td>
                  </tr>
                </Fragment>
              );
            })}
            {gapAt === items.length && (
              <tr>
                <td colSpan={8}>{gap}</td>
              </tr>
            )}
          </tbody>
        </Table>
      </div>
      <ul aria-label="Routing decisions" className="m-0 flex list-none flex-col gap-2 p-0 shell:hidden">
        {items.map((d, i) => {
          const bot = botMap.get(d.botId);
          const tries = attemptsText(d);
          return (
            <Fragment key={d.id}>
              {i === gapAt && <li>{gap}</li>}
              <li>
                <button type="button" onClick={() => onOpen(d)} className="flex w-full flex-col gap-1.5 rounded-panel border border-line bg-surface p-3.5 text-left">
                  <span className="flex items-center gap-2">
                    {bot && <BotAvatar color={bot.color} glyph={bot.glyph} size="sm" />}
                    <span className="min-w-0 flex-1 truncate font-medium">{botLabel(d.botId, botList)}</span>
                    <span className="font-mono text-[12px] text-subtle">{shortWhen(d.at)}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2 text-[12.5px]">
                    <span className="text-subtle">{TASK_INFO[d.task]?.label ?? d.task}</span>
                    <TierCell d={d} />
                    <span className="min-w-0 truncate">{choiceLabel(d.chosen, profiles)}</span>
                  </span>
                  <span className="flex flex-wrap gap-x-3 font-mono text-[12px] text-subtle">
                    {tries && <span className="text-ink">{tries}</span>}
                    {(d.inputTokens !== undefined || d.outputTokens !== undefined) && <span>{`${tokens(d.inputTokens ?? 0)} / ${tokens(d.outputTokens ?? 0)} tok`}</span>}
                    <span>{costOf(d)}</span>
                  </span>
                </button>
              </li>
            </Fragment>
          );
        })}
        {gapAt === items.length && <li>{gap}</li>}
      </ul>
    </>
  );
}

function TierCell({ d }: { d: RoutingDecision }) {
  if (!d.assessment) return <span className="text-[12.5px] text-subtle">Not scored</span>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <Pill tone={d.assessment.tier === "complex" ? "accent" : "neutral"}>{COMPLEXITY_LABEL[d.assessment.tier]}</Pill>
      <span className="font-mono text-[12px] text-subtle">{d.assessment.score.toFixed(2)}</span>
    </span>
  );
}
