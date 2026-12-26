import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Bot, Computer, ComputerState, CoordinatorPolicy } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { bytes, duration } from "../../lib/format.ts";
import { formatDateTime, formatShortWhen, formatTime } from "../../lib/time.ts";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { BotBuddy } from "../../ui/BotBuddy.tsx";
import {
  BotAvatar,
  Button,
  Card,
  Dialog,
  Drawer,
  EmptyState,
  Field,
  Icon,
  IconButton,
  Menu,
  PageHeader,
  Pill,
  QueryState,
  SectionLabel,
  Select,
  StatusDot,
  StatusPill,
  Table,
  computerStateView,
  toneText,
  useToast,
  type MenuItem,
  ColumnHeader,
  sideNavItem,
} from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { EventLog } from "./EventLog.tsx";
import { ExecDrawer } from "./ExecDrawer.tsx";
import { WorkspaceTool, type ComputerTool } from "./WorkspaceTool.tsx";
import { useBotMap, useConversationRefs } from "./hooks.ts";
import { canOperate, holderView, humanSpan, imageLabel, inUseLabel, isRunning, phaseLabel, SHARED_COMPUTER_NOTE, shutdownCountdown, type ConversationRef } from "./model.ts";
import { PolicyPanel } from "./PolicyPanel.tsx";
import { RestartDialog } from "./RestartDialog.tsx";
import { oneShot } from "./oneShot.ts";
import { StopDialog } from "./StopDialog.tsx";
import { snapshotDefaultChangedNotice, stopShortfall } from "./stopOutcome.ts";
import { UpdateDialog } from "./UpdateDialog.tsx";
import { BackupsDialog } from "./BackupsDialog.tsx";
import { useNow } from "./time.ts";

type StateFilter = "all" | "busy" | "ready" | "idle" | "transition" | "stopped" | "failed";
const STATE_FILTERS: { key: StateFilter; label: string; states: ComputerState[] }[] = [
  { key: "all", label: "All computers", states: [] },
  { key: "busy", label: "Busy", states: ["busy"] },
  { key: "ready", label: "Ready", states: ["ready"] },
  { key: "idle", label: "Idle", states: ["idle"] },
  { key: "transition", label: "Booting · Stopping", states: ["booting", "stopping"] },
  { key: "stopped", label: "Stopped", states: ["stopped"] },
  { key: "failed", label: "Failed", states: ["failed"] },
];

interface Filter {
  state: StateFilter;
  botId: string;
}

interface ToolSelection {
  id: string;
  tool: ComputerTool;
}

function hasTools(computer: Computer, bot: Bot | undefined, isAdmin: boolean) {
  return isAdmin && bot?.computer.enabled && !bot.archived && canOperate(computer);
}

/** /computers: the coordinator's fleet. Filter column, table (cards on phones), event log, and for admins the policy panel. */
export function ComputersPage() {
  const { isAdmin } = useViewer();
  // Mount the policy panel once: in the side column on wide screens, inline otherwise.
  const wide = useMediaQuery(BREAKPOINTS.wide);
  const computers = useQuery({ queryKey: qk.computers.list, queryFn: api.computers.list });
  const policy = useQuery({ queryKey: qk.computers.policy, queryFn: api.coordinator.policy });
  const { byId: bots, bots: botList } = useBotMap();
  const [filter, setFilter] = useState<Filter>({ state: "all", botId: "" });
  const [startOpen, setStartOpen] = useState(false);
  const [stopIdleOpen, setStopIdleOpen] = useState(false);
  const [selection, setSelection] = useState<ToolSelection>();
  const [logComputerId, setLogComputerId] = useState("");
  const logRef = useRef<HTMLDivElement>(null);
  const viewEvents = (c: Computer) => {
    setLogComputerId(c.id);
    requestAnimationFrame(() => {
      logRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      logRef.current?.focus({ preventScroll: true });
    });
  };

  const items = computers.data?.items ?? [];
  // Opening a file takes a lease. Keep the workspace open when that moves an
  // idle computer out of the selected filter, but follow its actual state.
  const selected = selection && items.find((c) => c.id === selection.id);
  const running = items.filter(isRunning).length;
  const max = policy.data?.maxConcurrent;
  const idle = items.filter((c) => c.state === "idle");
  const count = (states: ComputerState[]) => items.filter((c) => states.length === 0 || states.includes(c.state)).length;
  const shown = items.filter((c) => {
    const f = STATE_FILTERS.find((x) => x.key === filter.state)!;
    return (f.states.length === 0 || f.states.includes(c.state)) && (!filter.botId || c.botId === filter.botId);
  });

  return (
    <div className="flex min-w-0 flex-1">
      <FilterColumn computers={items} bots={bots} filter={filter} onChange={setFilter} />
      <main className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-ground">
        <PageHeader
          title="Computers"
          subtitle={max !== undefined ? `${running} of ${max} running` : computers.isPending ? "Loading…" : `${running} running`}
          actions={
            <>
              <ActionHint reason={idle.length === 0 && (computers.isPending ? "Loading computers…" : computers.isError ? "Computers unavailable" : "No idle computers")}>
                <Button aria-label="Stop all idle" className="max-shell:px-2" disabled={idle.length === 0} onClick={() => setStopIdleOpen(true)}>
                  <span>Stop <span className="max-shell:hidden">all </span>idle</span>
                </Button>
              </ActionHint>
              <Button variant="primary" className="max-shell:w-11 max-shell:px-0" icon={<Icon.Play size={16} />} onClick={() => setStartOpen(true)}>
                <span className="max-shell:sr-only">Start computer</span>
              </Button>
            </>
          }
        />
        <div className="flex flex-col gap-3 p-3 shell:gap-5 shell:p-6">
          <p role="note" className="m-0 flex items-start gap-2 text-[13px] text-subtle">
            <Icon.Info size={16} className="mt-0.5 shrink-0" />
            {SHARED_COMPUTER_NOTE}
          </p>
          {max !== undefined && <Capacity running={running} max={max} evict={policy.data?.evictLruWhenFull ?? true} />}
          <div className="flex gap-2 min-[1600px]:hidden">
            <label htmlFor="state-filter" className="sr-only">
              Show computers that are
            </label>
            <Select id="state-filter" className="min-w-0 shell:!w-[220px]" value={filter.state} onChange={(e) => setFilter({ ...filter, state: e.target.value as StateFilter })}>
              {STATE_FILTERS.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.key === "all" ? "All states" : f.label} ({count(f.states)})
                </option>
              ))}
            </Select>
            <label htmlFor="bot-filter" className="sr-only">
              Show computers of
            </label>
            <Select id="bot-filter" className="min-w-0 shell:!w-[220px]" value={filter.botId} onChange={(e) => setFilter({ ...filter, botId: e.target.value })}>
              <option value="">All bots</option>
              {[...new Set(items.map((c) => c.botId))].map((id) => (
                <option key={id} value={id}>
                  {bots.get(id)?.name ?? id}
                </option>
              ))}
            </Select>
          </div>
          <QueryState
            query={computers}
            isEmpty={(d) => d.items.length === 0}
            empty={
              <Card>
                <EmptyState
                  icon={<Icon.Computers />}
                  title="No computers yet"
                  action={
                    <Button variant="primary" onClick={() => setStartOpen(true)}>
                      Start a computer
                    </Button>
                  }
                >
                  A bot gets a computer the first time it needs one, or when you start it here.
                </EmptyState>
              </Card>
            }
          >
            {() =>
              shown.length === 0 ? (
                <Card>
                  <EmptyState title="Nothing matches this filter" action={<Button onClick={() => setFilter({ state: "all", botId: "" })}>Show all</Button>} />
                </Card>
              ) : (
                <ComputerList computers={shown} bots={bots} snapshotOnShutdown={policy.data?.snapshotOnShutdown ?? true} onViewEvents={viewEvents} onTool={setSelection} />
              )
            }
          </QueryState>
          <div ref={logRef} tabIndex={-1} className="scroll-mt-4 outline-none">
            <EventLog computers={items} computerId={logComputerId} onComputerIdChange={setLogComputerId} />
          </div>
          {/* The policy is an admin's concern (PUT /api/coordinator/policy is admin-only); members see only its consequences. */}
          {isAdmin && !wide && (
            <Card className="p-4">
              <PolicyPanel />
            </Card>
          )}
        </div>
      </main>
      {isAdmin && wide && (
        <aside aria-label="Computer policy" className="w-[320px] shrink-0 overflow-y-auto border-l border-line bg-surface p-4">
          <PolicyPanel />
        </aside>
      )}
      <StartDialog open={startOpen} onClose={() => setStartOpen(false)} bots={botList} computers={items} />
      <StopIdleDialog open={stopIdleOpen} onClose={() => setStopIdleOpen(false)} idle={idle} snapshot={policy.data?.snapshotOnShutdown ?? true} />
      {selection && (
        <Drawer open wide onClose={() => setSelection(undefined)}
          className="max-shell:w-full max-shell:border-l-0 max-shell:pl-[env(safe-area-inset-left)]"
          title={`${selection.tool === "files" ? "Files" : "Terminal"} on ${selected?.name ?? "computer"}`}>
          {selected && hasTools(selected, bots.get(selected.botId), isAdmin) ? (
            <div className="h-full p-2">
              <WorkspaceTool tool={selection.tool} computer={selected} />
            </div>
          ) : <p role="status" className="p-4 text-sm">This computer is no longer available.</p>}
        </Drawer>
      )}
    </div>
  );
}

function Capacity({ running, max, evict }: { running: number; max: number; evict: boolean }) {
  const segments = Math.min(max, 16);
  const filled = Math.min(segments, Math.round((running / max) * segments));
  return (
    <div className="flex items-center gap-3 text-[13px]">
      <span className="label-caps">Capacity</span>
      <span
        role="meter"
        aria-label="Running computers"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={running}
        aria-valuetext={`${running} of ${max} running`}
        className="flex h-2 max-w-[240px] flex-1 gap-1"
      >
        {Array.from({ length: segments }, (_, i) => (
          <span key={i} className={cn("flex-1 rounded-full", i < filled ? (running >= max ? "bg-busy" : "bg-accent") : "bg-line")} />
        ))}
      </span>
      <span className="font-mono">
        {running} of {max} running
      </span>
      {running >= max && (
        <span className="text-subtle max-shell:hidden">
          Full. {evict ? "The next start stops the idle computer used longest ago." : "New starts fail until one stops."}
        </span>
      )}
    </div>
  );
}

function FilterColumn({ computers, bots, filter, onChange }: { computers: Computer[]; bots: ReadonlyMap<string, Bot>; filter: Filter; onChange: (f: Filter) => void }) {
  const count = (states: ComputerState[]) => computers.filter((c) => states.length === 0 || states.includes(c.state)).length;
  const botIds = [...new Set(computers.map((c) => c.botId))];
  const row = sideNavItem(false);
  return (
    <aside aria-label="Filter computers" className="hidden w-[280px] shrink-0 flex-col overflow-y-auto border-r border-line bg-surface min-[1600px]:flex">
      <ColumnHeader title="Computers" />
      <div className="flex flex-col gap-0.5 p-2">
        <p className="m-0 px-2.5 pb-1 pt-2 label-caps">By state</p>
        {STATE_FILTERS.map((f) => {
          const active = filter.state === f.key;
          const view = f.states[0] ? computerStateView[f.states[0]] : null;
          return (
            <button key={f.key} type="button" aria-pressed={active} className={cn(row, active && "bg-sunken")} onClick={() => onChange({ ...filter, state: f.key })}>
              {view && <StatusDot hollow={view.hollow} className={toneText[view.tone]} />}
              <span className={cn("flex-1", f.key === "all" && "font-medium")}>{f.label}</span>
              <span className="font-mono text-subtle">{count(f.states)}</span>
            </button>
          );
        })}
        {botIds.length > 0 && <p className="m-0 px-2.5 pb-1 pt-4 label-caps">By bot</p>}
        {botIds.map((id) => {
          const bot = bots.get(id);
          const active = filter.botId === id;
          return (
            <button key={id} type="button" aria-pressed={active} className={cn(row, active && "bg-sunken")} onClick={() => onChange({ ...filter, botId: active ? "" : id })}>
              {bot && <BotAvatar color={bot.color} glyph={bot.glyph} size="xs" />}
              <span className="flex-1">{bot?.name ?? id}</span>
              <span className="font-mono text-subtle">{computers.filter((c) => c.botId === id).length}</span>
            </button>
          );
        })}
      </div>
    </aside>
  );
}

// --- The list ----------------------------------------------------------------

type OverlayKind = "stop" | "exec" | "restart" | "cold" | "restore" | "update" | "backups";
type Overlay = { kind: OverlayKind; computer: Computer } | null;

interface ListProps {
  computers: Computer[];
  bots: ReadonlyMap<string, Bot>;
  snapshotOnShutdown: boolean;
  onViewEvents: (c: Computer) => void;
  onTool: (selection: ToolSelection) => void;
}

/**
 * The table on wide screens, cards on phones; only one is mounted. No clock
 * here: each countdown cell subscribes to the shared clock itself, so a tick
 * re-renders a few cells instead of the whole list.
 */
function ComputerList({ computers, bots, snapshotOnShutdown, onViewEvents, onTool }: ListProps) {
  const { mayManage, isAdmin } = useViewer();
  const wide = useMediaQuery(BREAKPOINTS.shell);
  const conversations = useConversationRefs(computers);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const open = (kind: OverlayKind) => (computer: Computer) => setOverlay({ kind, computer });
  const handlers: RowHandlers = {
    onStop: open("stop"),
    onExec: open("exec"),
    onRestart: open("restart"),
    onColdBoot: open("cold"),
    onRestoreSnapshot: open("restore"),
    onUpdate: open("update"),
    onBackups: open("backups"),
    onViewEvents,
  };
  // Keep the overlay pointed at the freshest copy of its computer.
  const current = overlay && (computers.find((c) => c.id === overlay.computer.id) ?? overlay.computer);
  const mayForce = current ? mayManage(bots.get(current.botId)?.createdBy) : false;
  return (
    <>
      {wide ? (
        <Table
          aria-label="Computers"
          // The actions column stays in view while a narrow window scrolls the table sideways.
          className="[&_td]:align-middle [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap [&_td:last-child]:sticky [&_td:last-child]:right-0 [&_td:last-child]:bg-surface [&_th:last-child]:sticky [&_th:last-child]:right-0 [&_th:last-child]:bg-surface"
        >
          <thead>
            <tr>
              <th scope="col">Computer</th>
              <th scope="col">State</th>
              <th scope="col">{inUseLabel(isAdmin)}</th>
              <th scope="col">Uptime · idle</th>
              <th scope="col">Shuts down in</th>
              <th scope="col">Memory · disk</th>
              <th scope="col">Last snapshot</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {computers.map((c) => (
              <ComputerRow key={c.id} c={c} bot={bots.get(c.botId)} conversations={conversations} {...handlers} />
            ))}
          </tbody>
        </Table>
      ) : (
        <ul aria-label="Computers" className="m-0 flex list-none flex-col gap-3 p-0">
          {computers.map((c) => (
            <ComputerCard key={c.id} c={c} bot={bots.get(c.botId)} conversations={conversations} onTool={onTool} {...handlers} />
          ))}
        </ul>
      )}
      {current && (
        <StopDialog
          key={`stop-${current.id}`}
          computer={current}
          mayForce={mayForce}
          conversations={conversations}
          defaultSnapshot={snapshotOnShutdown}
          open={overlay.kind === "stop"}
          onClose={() => setOverlay(null)}
        />
      )}
      {current && (overlay.kind === "restart" || overlay.kind === "cold" || overlay.kind === "restore") && (
        <RestartDialog
          key={`${overlay.kind}-${current.id}`}
          computer={current}
          cold={overlay.kind === "cold"}
          defaultDiscardDirty={overlay.kind === "restore"}
          mayForce={mayForce}
          conversations={conversations}
          defaultSnapshot={snapshotOnShutdown}
          open
          onClose={() => setOverlay(null)}
        />
      )}
      {current && <ExecDrawer computer={current} open={overlay.kind === "exec"} onClose={() => setOverlay(null)} />}
      {current && (
        <UpdateDialog
          key={`update-${current.id}`}
          computer={current}
          mayForce={mayManage(bots.get(current.botId)?.createdBy)}
          conversations={conversations}
          open={overlay.kind === "update"}
          onClose={() => setOverlay(null)}
        />
      )}
      {current && (
        <BackupsDialog
          key={`backups-${current.id}`}
          computer={current}
          mayRestore={mayManage(bots.get(current.botId)?.createdBy)}
          open={overlay.kind === "backups"}
          onClose={() => setOverlay(null)}
        />
      )}
    </>
  );
}

interface RowHandlers {
  onStop: (c: Computer) => void;
  onExec: (c: Computer) => void;
  onRestart: (c: Computer) => void;
  onColdBoot: (c: Computer) => void;
  onRestoreSnapshot: (c: Computer) => void;
  onUpdate: (c: Computer) => void;
  onBackups: (c: Computer) => void;
  onViewEvents: (c: Computer) => void;
}

interface RowProps extends RowHandlers {
  c: Computer;
  bot?: Bot;
  conversations: ReadonlyMap<string, ConversationRef>;
}

function mib(n: number) {
  return n >= 1024 ? bytes(n * 1024 * 1024) : `${n} MiB`;
}

function Identity({ c, bot, mobile }: { c: Computer; bot?: Bot; mobile?: boolean }) {
  const specs = [`${c.memoryMiB} MiB`, c.diskMiB !== undefined ? `${mib(c.diskMiB)} disk` : null, c.image ? imageLabel(c.image) : distroName(c.distro)].filter(Boolean).join(" · ");
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {bot ? mobile ? (
        <BotBuddy name={bot.name} color={bot.color} glyph={bot.glyph} size={40}
          mood={c.state === "busy" || c.state === "booting" ? "working" : "idle"} />
      ) : <BotAvatar color={bot.color} glyph={bot.glyph} size="sm" /> : <span className="size-7 shrink-0 rounded-[7px] bg-sunken" />}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate font-mono text-[13px] max-shell:text-[15px] max-shell:font-medium">{c.name}</span>
        <span className="truncate text-[12px] text-subtle max-shell:whitespace-normal max-shell:[overflow-wrap:anywhere]" title={c.image}>
          {bot ? (
            <Link to="/chats/bots/$botId/advanced" params={{ botId: c.botId }} title={`Open ${bot.name}'s settings, including its computer`}>
              {bot.name}
            </Link>
          ) : (
            "Deleted bot"
          )}{" "}
          · {specs}
        </span>
        {!mobile && <Badges c={c} bot={bot} />}
      </span>
    </div>
  );
}

const badge = "h-[18px] px-1.5 text-[11px]";

/** Facts an operator scans for: simulated, network, how it last booted, which host runs it. */
function Badges({ c, bot }: { c: Computer; bot?: Bot }) {
  const running = isRunning(c);
  const items: ReactNode[] = [];
  if (c.provider === "mock")
    items.push(
      <Pill key="mock" tone="accent" className={badge} title="Simulated computer: commands run against a stand-in, not a VM.">
        Mock
      </Pill>,
    );
  if (bot)
    items.push(
      <Pill key="net" className={badge} title={bot.computer.network ? "The computer can reach the network." : "The computer has no network access."}>
        {bot.computer.network ? "Network" : "No network"}
      </Pill>,
    );
  if (running && c.bootKind)
    items.push(
      <Pill
        key="boot"
        className={badge}
        title={c.bootKind === "cold" ? "Booted with a fresh disk: no saved disk was restored." : "Booted from its saved disk."}
      >
        {c.bootKind === "cold" ? "Cold boot" : "Warm boot"}
      </Pill>,
    );
  if (running && c.screenSessions && c.screenSessions.length > 0) {
    const humanCount = c.screenSessions.filter((s) => s.mode === "human-control").length;
    const count = c.screenSessions.length;
    const detail = c.screenSessions
      .map((s) => (s.conversationId ? `${s.conversationId} (${s.mode})` : s.mode))
      .join(", ");
    items.push(
      <Pill
        key="screens"
        tone={humanCount > 0 ? "accent" : "neutral"}
        className={badge}
        title={`Active browser sessions: ${detail}`}
      >
        {count === 1 ? "1 browser" : `${count} browsers`}
        {humanCount > 0 ? " · takeover" : ""}
      </Pill>,
    );
  }
  // Only admins get host details; the server leaves them out for members.
  if (c.hostId)
    items.push(
      <span key="host" className="truncate font-mono text-[11px] text-subtle" title="Host running this computer">
        on {c.hostId}
      </span>,
    );
  if (items.length === 0) return null;
  return <span className="flex flex-wrap items-center gap-1">{items}</span>;
}

function distroName(d: string) {
  return d === "none" ? "No distro" : d.charAt(0).toUpperCase() + d.slice(1);
}

function Leases({ c, conversations }: Pick<RowProps, "c" | "conversations">) {
  // The expiry countdown reveals the lease length, a policy value only admins see.
  const { isAdmin } = useViewer();
  // Only a computer that is up and settled is free for work; booting or stopping ones are neither.
  if (c.leases.length === 0) return <span className="text-subtle">{c.state === "ready" || c.state === "idle" ? "Free" : "—"}</span>;
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {c.leases.map((l) => {
        const h = holderView(l.holder, conversations, l.holderLabel);
        return (
          <li key={l.id} className="flex flex-col leading-tight">
            <span className="text-[13px]">
              {h.kind}
              {h.detail &&
                (h.conversationId && h.kind === "Chat" ? (
                  <>
                    {" · "}
                    <Link to="/chats/$conversationId" params={{ conversationId: h.conversationId }}>
                      {h.detail}
                    </Link>
                  </>
                ) : (
                  <span className="text-subtle"> · {h.detail}</span>
                ))}
            </span>
            {isAdmin && <LeaseExpiry acquiredAt={l.acquiredAt} expiresAt={l.expiresAt} />}
          </li>
        );
      })}
    </ul>
  );
}

function LeaseExpiry({ acquiredAt, expiresAt }: { acquiredAt: number; expiresAt: number }) {
  const left = expiresAt - useNow(true);
  return (
    <span className={cn("font-mono text-[12px]", left <= 0 ? "text-danger" : "text-subtle")} title={`Held since ${formatTime(acquiredAt)}`}>
      {left <= 0 ? "expired, not renewed" : `expires in ${humanSpan(left)}`}
    </span>
  );
}

function Uptime({ c }: { c: Computer }) {
  const ticking = isRunning(c) && !!c.startedAt;
  const now = useNow(ticking);
  const up = ticking ? duration(now - c.startedAt!) : null;
  const idle = ticking && c.idleSince && c.state === "idle" ? humanSpan(now - c.idleSince) : null;
  return (
    <span className="flex flex-col font-mono leading-tight">
      <span className={up ? "" : "text-subtle"}>{up ?? "—"}</span>
      {idle && <span className="text-[12px] text-subtle">idle {idle}</span>}
    </span>
  );
}

function Countdown({ c }: { c: Computer }) {
  const ticking = c.state === "idle" && c.shutdownAt !== undefined;
  const now = useNow(ticking);
  const cd = ticking ? shutdownCountdown(c.shutdownAt, now) : null;
  if (!cd) return <span className="font-mono text-subtle">—</span>;
  return (
    <span className={cn("font-mono", cd.soon ? "font-medium text-busy" : "text-ink")} aria-label={`Shuts down in ${cd.text}`}>
      {cd.text}
    </span>
  );
}

/** "Restoring · 0:12": what the coordinator is doing right now, and for how long. */
function Phase({ c }: { c: Computer }) {
  const now = useNow(!!c.phase && c.phaseStartedAt !== undefined);
  if (!c.phase) return null;
  return (
    <span className="font-mono text-[12px] text-subtle">
      {phaseLabel(c.phase)}
      {c.phaseStartedAt !== undefined && ` · ${humanSpan(now - c.phaseStartedAt)}`}
    </span>
  );
}

function StateCell({ c, align = "start" }: { c: Computer; align?: "start" | "end" }) {
  return (
    <span className={cn("flex flex-col gap-1", align === "end" ? "items-end" : "items-start")}>
      <span className="inline-flex items-center gap-1.5 max-shell:flex-col max-shell:items-end">
        <StatusPill state={c.state} />
        <UpdateBadge c={c} />
      </span>
      <Phase c={c} />
    </span>
  );
}

/** Live resource use, when the host reports it. */
function Usage({ c }: { c: Computer }) {
  const rss = c.rssMiB !== undefined && isRunning(c) ? `${Math.round(c.rssMiB)} of ${c.memoryMiB} MiB` : null;
  const disk = c.diskAllocatedBytes !== undefined ? `${bytes(c.diskAllocatedBytes)}${c.diskMiB !== undefined ? ` of ${mib(c.diskMiB)}` : ""} disk` : null;
  if (!rss && !disk) return <span className="font-mono text-subtle">—</span>;
  return (
    <span className="flex flex-col font-mono leading-tight">
      {rss && <span title="Memory the computer's process uses now">{rss}</span>}
      {disk && (
        <span className="text-[12px] text-subtle" title="Disk blocks actually written">
          {disk}
        </span>
      )}
    </span>
  );
}

function Snapshot({ c }: { c: Computer }) {
  const s = c.lastSnapshot;
  return (
    <span className="flex flex-col items-start gap-1">
      {s ? (
        <span className="flex flex-col font-mono leading-tight" title={[formatDateTime(s.at, { weekday: true, year: true, zone: true }), s.sha256 && `sha256 ${s.sha256}`].filter(Boolean).join("\n")}>
          <span>{formatShortWhen(s.at)}</span>
          <span className="text-[12px] text-subtle">{bytes(s.storedBytes ?? s.bytes)}</span>
        </span>
      ) : (
        <span className="font-mono text-subtle">—</span>
      )}
      {c.dirtyLocal && (
        <Pill
          tone="busy"
          dot
          className={badge}
          title="This host's disk has changes the last snapshot does not. Booting on another host, or a cold boot, would lose them; snapshot now to keep them."
        >
          Local newer than snapshot
        </Pill>
      )}
    </span>
  );
}

const COLUMNS = 8;

function ComputerRow({ c, bot, conversations, ...handlers }: RowProps) {
  return (
    <>
      <tr className={c.error ? "[&>td]:!border-b-0" : undefined}>
        <td>
          <Identity c={c} bot={bot} />
        </td>
        <td>
          <StateCell c={c} />
        </td>
        <td className="!whitespace-normal">
          <Leases c={c} conversations={conversations} />
        </td>
        <td>
          <Uptime c={c} />
        </td>
        <td>
          <Countdown c={c} />
        </td>
        <td>
          <Usage c={c} />
        </td>
        <td>
          <Snapshot c={c} />
        </td>
        <td className="text-right">
          <Actions c={c} bot={bot} {...handlers} />
        </td>
      </tr>
      {c.error && (
        <tr>
          <td colSpan={COLUMNS} className="!static !whitespace-normal !pt-0">
            <ErrorLine message={c.error} failed={c.state === "failed"} onViewEvents={() => handlers.onViewEvents(c)} />
          </td>
        </tr>
      )}
    </>
  );
}

/** The server answering this page has a newer base image than the one the computer booted. */
function UpdateBadge({ c }: { c: Computer }) {
  if (!c.updateAvailable || !canOperate(c)) return null;
  return (
    <Pill tone="accent" title="A newer base image is available. The computer moves onto it at its next restart.">
      New image
    </Pill>
  );
}

/** A computer's last error, on any state: a running computer can still carry one (a failed snapshot, a degraded boot). */
function ErrorLine({ message, failed, onViewEvents }: { message: string; failed: boolean; onViewEvents: () => void }) {
  return (
    <p className={cn("m-0 flex items-start gap-1.5 text-[13px]", failed ? "text-danger" : "text-busy")}>
      <Icon.Alert size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0">
        {message}{" "}
        <button type="button" className="text-accent underline-offset-2 hover:underline" onClick={onViewEvents}>
          View events
        </button>
      </span>
    </p>
  );
}

function ComputerCard({ c, bot, conversations, onTool, ...handlers }: RowProps & Pick<ListProps, "onTool">) {
  const { isAdmin } = useViewer();
  const tools = hasTools(c, bot, isAdmin);
  return (
    <li>
      <Card className="flex flex-col gap-2 p-3 [overflow-wrap:anywhere]">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <Identity c={c} bot={bot} mobile />
          </div>
          <StateCell c={c} align="end" />
        </div>
        <Badges c={c} bot={bot} />
        {c.leases.length > 0 && (
          <div className="flex flex-wrap items-baseline gap-2 text-[13px]">
            <span className="text-subtle">{inUseLabel(isAdmin)}</span>
            <Leases c={c} conversations={conversations} />
          </div>
        )}
        {c.error && <ErrorLine message={c.error} failed={c.state === "failed"} onViewEvents={() => handlers.onViewEvents(c)} />}
        <div className="flex flex-wrap justify-end gap-1.5">
          {tools && (
            <>
              <Button size="sm" className="min-h-11 flex-1 max-shell:gap-1 max-shell:px-1.5 max-shell:text-accent" onClick={() => onTool({ id: c.id, tool: "terminal" })}>
                <Icon.Terminal size={17} className="shrink-0 max-[360px]:hidden" /> Terminal
              </Button>
              <Button size="sm" className="min-h-11 flex-1 max-shell:gap-1 max-shell:px-1.5 max-shell:text-accent" onClick={() => onTool({ id: c.id, tool: "files" })}>
                <Icon.File size={15} className="shrink-0 max-[360px]:hidden" /> Files
              </Button>
            </>
          )}
          <Actions c={c} bot={bot} {...handlers} />
        </div>
        <details className="group border-t border-line text-[13px]">
          <summary className="-mb-2 flex min-h-11 cursor-pointer list-none items-center gap-1 font-medium text-subtle group-open:mb-1 [&::-webkit-details-marker]:hidden">
            <Icon.ChevronRight size={15} className="group-open:rotate-90" /> Details
            {c.state === "idle" && c.shutdownAt !== undefined && (
              <span className="ml-auto text-xs font-normal">Shuts down in <Countdown c={c} /></span>
            )}
          </summary>
          <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2">
            <CardFact label="Uptime"><Uptime c={c} /></CardFact>
            <CardFact label="Last snapshot"><Snapshot c={c} /></CardFact>
            <CardFact label="Memory · disk" wide><Usage c={c} /></CardFact>
          </dl>
        </details>
      </Card>
    </li>
  );
}

function CardFact({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-0.5", wide && "col-span-2")}>
      <dt className="text-[12px] text-subtle">{label}</dt>
      <dd className="m-0 min-w-0">{children}</dd>
    </div>
  );
}

function Actions({ c, bot, onStop, onExec, onRestart, onColdBoot, onRestoreSnapshot, onUpdate, onBackups, onViewEvents }: { c: Computer; bot?: Bot } & RowHandlers) {
  const { mayManage } = useViewer();
  const client = useQueryClient();
  const toast = useToast();
  const refresh = () => void client.invalidateQueries({ queryKey: qk.computers.all });
  const start = useMutation({
    ...oneShot,
    mutationFn: () => api.computers.start(c.botId),
    onSuccess: () => (refresh(), toast.success(`${c.name} is running.`)),
    onError: (err) => (refresh(), toast.error(errorMessage(err))),
  });
  const snapshot = useMutation({
    ...oneShot,
    mutationFn: () => api.computers.snapshot(c.id),
    onSuccess: (r) => (refresh(), toast.success(r.lastSnapshot ? `Snapshot saved (${bytes(r.lastSnapshot.storedBytes ?? r.lastSnapshot.bytes)}).` : "Snapshot saved.")),
    onError: (err) => toast.error(errorMessage(err)),
  });
  const startable = c.state === "stopped" || c.state === "failed";
  // An archived bot's computer stays stopped until the bot is restored.
  const archived = !!bot?.archived;
  const unavailable = !bot ? "Bot unavailable" : !bot.computer.enabled ? "Computer disabled for this bot" : undefined;
  const commandReason = archived ? "Restore the archived bot first" : c.state === "stopping" ? "Shutdown in progress" : unavailable;
  const runningReason = canOperate(c) ? undefined : `Computer is ${c.state}`;
  const snapshotReason = snapshot.isPending ? "Saving snapshot…" : runningReason;
  const restartReason = archived ? "Restore the archived bot first" : unavailable ?? runningReason;
  // A cold boot throws the disk away, so the server allows it only to the bot's creator or an admin.
  const mayCold = mayManage(bot?.createdBy);
  const coldReason =
    archived ? "Restore the archived bot first" : unavailable ?? (startable || canOperate(c) ? undefined : `Computer is ${c.state}`);
  const updateReason = runningReason ?? (c.updateAvailable ? undefined : "Already on the current image");
  const items: MenuItem[] = [
    { label: menuLabel("Run a command…", commandReason), onSelect: () => onExec(c), disabled: !!commandReason },
    { label: menuLabel("Snapshot now", snapshotReason), onSelect: () => snapshot.mutate(), disabled: !!snapshotReason },
    { label: menuLabel("Restart…", restartReason), onSelect: () => onRestart(c), disabled: !!restartReason },
    { label: menuLabel("Update to the new image…", updateReason), onSelect: () => onUpdate(c), disabled: !!updateReason },
    { label: "Backups…", onSelect: () => onBackups(c) },
    ...(mayCold && c.dirtyLocal && c.lastSnapshot
      ? [{ label: menuLabel("Restore last snapshot…", coldReason), onSelect: () => onRestoreSnapshot(c), disabled: !!coldReason, danger: true }]
      : []),
    ...(mayCold ? [{ label: menuLabel("Cold boot (skip snapshot)…", coldReason), onSelect: () => onColdBoot(c), disabled: !!coldReason, danger: true }] : []),
    { label: "View events", onSelect: () => onViewEvents(c) },
    { label: menuLabel("Stop…", runningReason), onSelect: () => onStop(c), disabled: !!runningReason, danger: true },
  ];
  return (
    <div className="inline-flex items-center gap-1">
      {startable && archived ? (
        <span className="px-1 text-[12px] text-subtle">{bot!.name} is archived</span>
      ) : startable ? (
        <ActionHint reason={unavailable}>
          <Button size="sm" loading={start.isPending} disabled={!!unavailable} onClick={() => start.mutate()}>
            Start
          </Button>
        </ActionHint>
      ) : canOperate(c) ? (
        <>
          {c.updateAvailable && (
            <Button size="sm" className="max-shell:hidden" onClick={() => onUpdate(c)}>
              Update
            </Button>
          )}
          <Button size="sm" className="max-shell:min-h-11 max-shell:px-2" onClick={() => onStop(c)}>
            Stop
          </Button>
        </>
      ) : null}
      <Menu
        trigger={
          <IconButton label={`More actions for ${c.name}`} size="sm" className="max-shell:size-11">
            <Icon.More size={16} />
          </IconButton>
        }
        items={items}
      />
    </div>
  );
}

// --- Dialogs -----------------------------------------------------------------

function menuLabel(label: string, reason?: string) {
  if (!reason) return label;
  return <span>{label}<small className="block text-subtle">{reason}</small></span>;
}

function StartDialog({ open, onClose, bots, computers }: { open: boolean; onClose: () => void; bots: Bot[]; computers: Computer[] }) {
  const client = useQueryClient();
  const toast = useToast();
  const byBot = useMemo(() => new Map(computers.map((c) => [c.botId, c])), [computers]);
  // An archived bot's computer stays stopped until the bot is restored.
  const startable = bots.filter((b) => !b.archived && b.computer.enabled && !isRunning(byBot.get(b.id) ?? { state: "stopped" }));
  const [botId, setBotId] = useState("");
  const chosen = startable.find((b) => b.id === botId) ?? startable[0];
  const start = useMutation({
    ...oneShot,
    mutationFn: (id: string) => api.computers.start(id),
    onSuccess: (c) => toast.success(`${c.name} is running.`),
    onSettled: () => void client.invalidateQueries({ queryKey: qk.computers.all }),
  });
  // reset() detaches a dismissed attempt, so its result cannot close the dialog reopened later.
  const close = () => {
    if (start.isPending) toast.show("The start request was already sent, so the computer may still boot.", "info");
    start.reset();
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Start a computer"
      description="Boots the bot's computer now, restoring its last snapshot, instead of waiting for it to need one."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!chosen} loading={start.isPending} onClick={() => chosen && start.mutate(chosen.id, { onSuccess: onClose })}>
            Start
          </Button>
        </>
      }
    >
      {startable.length === 0 ? (
        <p className="m-0 text-[13px] text-subtle">Every bot with a computer already has it running.</p>
      ) : (
        <div className="flex flex-col gap-3">
          <Field label="Bot">
            {({ id }) => (
              <Select id={id} value={chosen?.id ?? ""} onChange={(e) => setBotId(e.target.value)}>
                {startable.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} · {b.computer.memoryMiB} MiB {distroName(b.computer.distro)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {start.error && (
            <p role="alert" className="m-0 text-[13px] text-danger">
              {errorMessage(start.error)}
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}

/** The computers and option the user confirmed in "Stop all idle". */
interface StopBatch {
  computers: { id: string; name: string }[];
  snapshot: boolean;
  /** This press. Cancel aborts it; `sent` says whether any stop already left. */
  attempt: StopAttempt;
}
interface StopAttempt {
  controller: AbortController;
  sent: boolean;
}

function StopIdleDialog({ open, onClose, idle, snapshot }: { open: boolean; onClose: () => void; idle: Computer[]; snapshot: boolean }) {
  const client = useQueryClient();
  const toast = useToast();
  const attempt = useRef<StopAttempt | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // What the user confirmed is frozen when Stop is pressed: the ids listed and the
  // snapshot option. Live updates may change `idle` meanwhile; they never add to it.
  const stopAll = useMutation({
    ...oneShot,
    mutationFn: async ({ computers, snapshot, attempt }: StopBatch) => {
      const { signal } = attempt.controller;
      // Check each confirmed computer is still idle, from the server rather than the
      // cache. If that check fails or the user cancels during it, nothing is sent.
      // The snapshot choice here is the policy's, so the policy is read again too: if it
      // changed elsewhere, nothing is sent and the dialog shows the new choice.
      const [list, policy] = await Promise.all([api.computers.list({ signal }), api.coordinator.policy()]);
      client.setQueryData<CoordinatorPolicy>(qk.computers.policy, policy);
      signal.throwIfAborted();
      if (policy.snapshotOnShutdown !== snapshot) return { kind: "policy-changed" as const, snapshotOnShutdown: policy.snapshotOnShutdown };
      const now = new Map(list.items.map((c) => [c.id, c]));
      const targets = computers.filter((c) => now.get(c.id)?.state === "idle");
      const skipped = computers.filter((c) => !targets.includes(c)).map((c) => c.name);
      // Sent together; each is checked against Cancel as it goes, so no stop leaves after it.
      const results = await Promise.allSettled(
        targets.map((c) => {
          signal.throwIfAborted();
          attempt.sent = true;
          return api.computers.stop(c.id, { snapshot });
        }),
      );
      // Only an answer showing the computer stopped (with a snapshot, if asked) counts as stopped.
      const failed = results.flatMap((r, i) =>
        r.status === "rejected" ? [`${targets[i]!.name}: ${errorMessage(r.reason)}`] : (stopShortfall(r.value, snapshot) ?? []),
      );
      return { kind: "done" as const, stopped: targets.length - failed.length, skipped, failed };
    },
    onSuccess: (r) => {
      if (r.kind !== "done") return;
      const { stopped, skipped, failed } = r;
      const parts = [
        stopped ? `Stopped ${stopped} idle computer${stopped === 1 ? "" : "s"}.` : "No computers stopped.",
        skipped.length ? `Left alone because no longer idle: ${skipped.join(", ")}.` : "",
        failed.length ? `Did not stop: ${failed.join(" ")}` : "",
      ].filter(Boolean);
      if (failed.length) toast.error(parts.join(" "));
      else if (skipped.length || !stopped) toast.show(parts.join(" "), "info");
      else toast.success(parts[0]);
    },
    onSettled: () => void client.invalidateQueries({ queryKey: qk.computers.all }),
  });
  const press = () => {
    const a: StopAttempt = { controller: new AbortController(), sent: false };
    attempt.current = a;
    setNotice(null);
    stopAll.mutate(
      { computers: idle.map(({ id, name }) => ({ id, name })), snapshot, attempt: a },
      { onSuccess: (r) => (r.kind === "done" ? onClose() : setNotice(snapshotDefaultChangedNotice(r.snapshotOnShutdown))) },
    );
  };
  /** Stops anything not yet sent. Returns whether stops had already left. */
  const cancel = () => {
    const a = attempt.current;
    attempt.current = null;
    a?.controller.abort();
    return !!a?.sent;
  };
  // Leaving the page cancels the same way.
  useEffect(() => () => void cancel(), []);
  // Stops already sent cannot be recalled; their results still arrive as a toast.
  // reset() detaches the attempt, so it cannot close or change the dialog when reopened.
  const close = () => {
    if (stopAll.isPending && cancel()) toast.show("The stop requests were already sent, so those computers may still stop.", "info");
    else if (stopAll.isPending) toast.show("Cancelled. No computers were stopped.", "info");
    stopAll.reset();
    setNotice(null);
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Stop all idle computers?"
      description={snapshot ? "Each one saves a snapshot first." : "No snapshot is saved."}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="danger" loading={stopAll.isPending} disabled={idle.length === 0} onClick={press}>
            Stop {idle.length}
          </Button>
        </>
      }
    >
      {idle.length === 0 && <p className="text-[13px] text-subtle">No idle computers to stop.</p>}
      {notice && (
        <p role="alert" className="m-0 mb-2 text-[13px] text-danger">
          {notice}
        </p>
      )}
      {stopAll.error && (
        <p role="alert" className="m-0 mb-2 text-[13px] text-danger">
          Nothing was stopped. {errorMessage(stopAll.error)}
        </p>
      )}
      <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-[13px]">
        {idle.map((c) => (
          <li key={c.id}>{c.name}</li>
        ))}
      </ul>
    </Dialog>
  );
}
