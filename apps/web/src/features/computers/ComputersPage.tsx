import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Bot, Computer, ComputerState, CoordinatorPolicy } from "@botyard/core";
import { ApiError, api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { bytes, duration, shortWhen } from "../../lib/format.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import {
  BotAvatar,
  Button,
  Card,
  Dialog,
  EmptyState,
  Field,
  Icon,
  IconButton,
  Menu,
  PageHeader,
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
import { useBotMap, useConversationRefs } from "./hooks.ts";
import { canOperate, holderView, humanSpan, isRunning, SHARED_COMPUTER_NOTE, shutdownCountdown, type ConversationRef } from "./model.ts";
import { PolicyPanel } from "./PolicyPanel.tsx";
import { oneShot } from "./oneShot.ts";
import { START_COMPUTER_KEY, useStartingBots } from "./start.ts";
import { StopDialog } from "./StopDialog.tsx";
import { answerLost, policyChangedNotice, stopVerdict } from "./stopOutcome.ts";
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

/** /computers: the coordinator's fleet. Filter column, table (cards on phones), event log, policy panel. */
export function ComputersPage() {
  const { isAdmin } = useViewer();
  const computers = useQuery({ queryKey: qk.computers.list, queryFn: api.computers.list });
  const policy = useQuery({ queryKey: qk.computers.policy, queryFn: api.coordinator.policy });
  const { byId: bots, bots: botList } = useBotMap();
  const [filter, setFilter] = useState<Filter>({ state: "all", botId: "" });
  const [startOpen, setStartOpen] = useState(false);
  const [stopIdleOpen, setStopIdleOpen] = useState(false);

  const items = computers.data?.items ?? [];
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
              <span className="hidden shell:inline-flex">
                <ActionHint reason={idle.length === 0 && (computers.isPending ? "Loading computers…" : computers.isError ? "Computers unavailable" : "No idle computers")}>
                  <Button disabled={idle.length === 0} onClick={() => setStopIdleOpen(true)}>
                    Stop all idle
                  </Button>
                </ActionHint>
              </span>
              <Button variant="primary" icon={<Icon.Play size={14} />} onClick={() => setStartOpen(true)}>
                <span className="max-shell:sr-only">Start computer</span>
              </Button>
            </>
          }
        />
        <div className="flex flex-col gap-5 p-4 shell:p-6">
          <p role="note" className="m-0 flex items-start gap-2 text-[13px] text-subtle">
            <Icon.Info size={16} className="mt-0.5 shrink-0" />
            {SHARED_COMPUTER_NOTE}
          </p>
          {max !== undefined && <Capacity running={running} max={max} evict={policy.data?.evictLruWhenFull ?? true} />}
          <div className="flex gap-2 min-[1600px]:hidden">
            <label htmlFor="state-filter" className="sr-only">
              Show computers that are
            </label>
            <Select id="state-filter" className="shell:!w-[220px]" value={filter.state} onChange={(e) => setFilter({ ...filter, state: e.target.value as StateFilter })}>
              {STATE_FILTERS.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label} ({count(f.states)})
                </option>
              ))}
            </Select>
            <label htmlFor="bot-filter" className="sr-only">
              Show computers of
            </label>
            <Select id="bot-filter" className="shell:!w-[220px]" value={filter.botId} onChange={(e) => setFilter({ ...filter, botId: e.target.value })}>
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
                <ComputerList computers={shown} bots={bots} snapshotOnShutdown={policy.data?.snapshotOnShutdown ?? true} />
              )
            }
          </QueryState>
          <EventLog computers={items} />
          {/* Changing the policy is admin-only (PUT /api/coordinator/policy). */}
          {isAdmin && (
            <Card className="p-4 wide:hidden">
              <PolicyPanel />
            </Card>
          )}
        </div>
      </main>
      {isAdmin && (
        <aside aria-label="Computer policy" className="hidden w-[320px] shrink-0 overflow-y-auto border-l border-line bg-surface p-4 wide:block">
          <PolicyPanel />
        </aside>
      )}
      <StartDialog open={startOpen} onClose={() => setStartOpen(false)} bots={botList} computers={items} />
      <StopIdleDialog open={stopIdleOpen} onClose={() => setStopIdleOpen(false)} idle={idle} snapshot={policy.data?.snapshotOnShutdown ?? true} />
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

type Overlay = { kind: "stop" | "exec"; computer: Computer } | null;

function ComputerList({ computers, bots, snapshotOnShutdown }: { computers: Computer[]; bots: ReadonlyMap<string, Bot>; snapshotOnShutdown: boolean }) {
  const { mayManage } = useViewer();
  const now = useNow();
  const conversations = useConversationRefs(computers);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const open = (kind: "stop" | "exec") => (computer: Computer) => setOverlay({ kind, computer });
  // Keep the overlay pointed at the freshest copy of its computer.
  const current = overlay && (computers.find((c) => c.id === overlay.computer.id) ?? overlay.computer);
  return (
    <>
      <div className="hidden shell:block">
        <Table
          aria-label="Computers"
          // The actions column stays in view while a narrow window scrolls the table sideways.
          className="[&_td]:align-middle [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap [&_td:last-child]:sticky [&_td:last-child]:right-0 [&_td:last-child]:bg-surface [&_th:last-child]:sticky [&_th:last-child]:right-0 [&_th:last-child]:bg-surface"
        >
          <thead>
            <tr>
              <th scope="col">Computer</th>
              <th scope="col">State</th>
              <th scope="col">Lease holder</th>
              <th scope="col">Uptime · idle</th>
              <th scope="col">Shuts down in</th>
              <th scope="col">Last snapshot</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {computers.map((c) => (
              <ComputerRow key={c.id} c={c} bot={bots.get(c.botId)} now={now} conversations={conversations} onStop={open("stop")} onExec={open("exec")} />
            ))}
          </tbody>
        </Table>
      </div>
      <ul aria-label="Computers" className="m-0 flex list-none flex-col gap-3 p-0 shell:hidden">
        {computers.map((c) => (
          <ComputerCard key={c.id} c={c} bot={bots.get(c.botId)} now={now} conversations={conversations} onStop={open("stop")} onExec={open("exec")} />
        ))}
      </ul>
      {current && (
        <StopDialog
          key={current.id}
          computer={current}
          mayForce={mayManage(bots.get(current.botId)?.createdBy)}
          conversations={conversations}
          defaultSnapshot={snapshotOnShutdown}
          open={overlay.kind === "stop"}
          onClose={() => setOverlay(null)}
        />
      )}
      {current && <ExecDrawer computer={current} open={overlay.kind === "exec"} onClose={() => setOverlay(null)} />}
    </>
  );
}

interface RowProps {
  c: Computer;
  bot?: Bot;
  now: number;
  conversations: ReadonlyMap<string, ConversationRef>;
  onStop: (c: Computer) => void;
  onExec: (c: Computer) => void;
}

function Identity({ c, bot }: { c: Computer; bot?: Bot }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {bot ? <BotAvatar color={bot.color} glyph={bot.glyph} size="sm" /> : <span className="size-7 shrink-0 rounded-[7px] bg-sunken" />}
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-mono text-[13px]">{c.name}</span>
        <span className="truncate text-[12px] text-subtle">
          {bot?.name ?? "Deleted bot"} · {c.memoryMiB} MiB · {distroName(c.distro)}
        </span>
      </span>
    </div>
  );
}

function distroName(d: string) {
  return d === "none" ? "No distro" : d.charAt(0).toUpperCase() + d.slice(1);
}

function Leases({ c, now, conversations }: Pick<RowProps, "c" | "now" | "conversations">) {
  if (c.leases.length === 0) return <span className="text-subtle">{c.state === "idle" ? "Released" : "No lease"}</span>;
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {c.leases.map((l) => {
        const h = holderView(l.holder, conversations);
        const left = l.expiresAt - now;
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
            <span className={cn("font-mono text-[12px]", left <= 0 ? "text-danger" : "text-subtle")} title={`Held since ${new Date(l.acquiredAt).toLocaleTimeString()}`}>
              {left <= 0 ? "expired, not renewed" : `expires in ${humanSpan(left)}`}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Uptime({ c, now }: { c: Computer; now: number }) {
  const up = isRunning(c) && c.startedAt ? duration(now - c.startedAt) : null;
  const idle = c.idleSince && c.state === "idle" ? humanSpan(now - c.idleSince) : null;
  return (
    <span className="flex flex-col font-mono leading-tight">
      <span className={up ? "" : "text-subtle"}>{up ?? "—"}</span>
      {idle && <span className="text-[12px] text-subtle">idle {idle}</span>}
    </span>
  );
}

function Countdown({ c, now }: { c: Computer; now: number }) {
  const cd = c.state === "idle" ? shutdownCountdown(c.shutdownAt, now) : null;
  if (!cd) return <span className="font-mono text-subtle">—</span>;
  return (
    <span className={cn("font-mono", cd.soon ? "font-medium text-busy" : "text-ink")} aria-label={`Shuts down in ${cd.text}`}>
      {cd.text}
    </span>
  );
}

function Snapshot({ c }: { c: Computer }) {
  if (!c.lastSnapshot) return <span className="font-mono text-subtle">—</span>;
  return (
    <span className="flex flex-col font-mono leading-tight" title={new Date(c.lastSnapshot.at).toLocaleString()}>
      <span>{shortWhen(c.lastSnapshot.at)}</span>
      <span className="text-[12px] text-subtle">{bytes(c.lastSnapshot.storedBytes ?? c.lastSnapshot.bytes)}</span>
    </span>
  );
}

function stateLabel(c: Computer): ReactNode {
  return <StatusPill state={c.state} />;
}

function ComputerRow({ c, bot, now, conversations, onStop, onExec }: RowProps) {
  return (
    <>
      <tr className={c.error && c.state === "failed" ? "[&>td]:!border-b-0" : undefined}>
        <td>
          <Identity c={c} bot={bot} />
        </td>
        <td>{stateLabel(c)}</td>
        <td className="!whitespace-normal">
          <Leases c={c} now={now} conversations={conversations} />
        </td>
        <td>
          <Uptime c={c} now={now} />
        </td>
        <td>
          <Countdown c={c} now={now} />
        </td>
        <td>
          <Snapshot c={c} />
        </td>
        <td className="text-right">
          <Actions c={c} bot={bot} onStop={onStop} onExec={onExec} />
        </td>
      </tr>
      {c.error && c.state === "failed" && (
        <tr>
          <td colSpan={7} className="!static !whitespace-normal !pt-0">
            <ErrorLine message={c.error} />
          </td>
        </tr>
      )}
    </>
  );
}

function ErrorLine({ message }: { message: string }) {
  return (
    <p className="m-0 flex items-start gap-1.5 text-[13px] text-danger">
      <Icon.Alert size={14} className="mt-0.5 shrink-0" />
      {message}
    </p>
  );
}

function ComputerCard({ c, bot, now, conversations, onStop, onExec }: RowProps) {
  const cd = c.state === "idle" ? shutdownCountdown(c.shutdownAt, now) : null;
  return (
    <li>
      <Card className="flex flex-col gap-3 p-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <Identity c={c} bot={bot} />
          </div>
          {stateLabel(c)}
        </div>
        <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 text-[13px]">
          <CardFact label="Lease holder" wide>
            <Leases c={c} now={now} conversations={conversations} />
          </CardFact>
          <CardFact label="Uptime">
            <Uptime c={c} now={now} />
          </CardFact>
          <CardFact label="Shuts down in">{cd ? <Countdown c={c} now={now} /> : <span className="font-mono text-subtle">—</span>}</CardFact>
          <CardFact label="Last snapshot">
            <Snapshot c={c} />
          </CardFact>
        </dl>
        {c.error && c.state === "failed" && <ErrorLine message={c.error} />}
        <div className="flex justify-end">
          <Actions c={c} bot={bot} onStop={onStop} onExec={onExec} />
        </div>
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

function Actions({ c, bot, onStop, onExec }: { c: Computer; bot?: Bot; onStop: (c: Computer) => void; onExec: (c: Computer) => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const refresh = () => void client.invalidateQueries({ queryKey: qk.computers.all });
  const startingBots = useStartingBots();
  const start = useMutation({
    ...oneShot,
    mutationKey: START_COMPUTER_KEY,
    mutationFn: (botId: string) => api.computers.start(botId),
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
  const alreadyStarting = startingBots.has(c.botId);
  const startingHere = start.isPending && start.variables === c.botId;
  const startReason = unavailable ?? (alreadyStarting && !startingHere ? `${bot?.name ?? c.name} is already starting` : undefined);
  const commandReason = archived ? "Restore the archived bot first" : c.state === "stopping" ? "Shutdown in progress" : unavailable;
  const runningReason = canOperate(c) ? undefined : `Computer is ${c.state}`;
  const snapshotReason = snapshot.isPending ? "Saving snapshot…" : runningReason;
  const items: MenuItem[] = [
    { label: menuLabel("Run a command…", commandReason), onSelect: () => onExec(c), disabled: !!commandReason },
    { label: menuLabel("Snapshot now", snapshotReason), onSelect: () => snapshot.mutate(), disabled: !!snapshotReason },
    { label: menuLabel("Stop…", runningReason), onSelect: () => onStop(c), disabled: !!runningReason, danger: true },
  ];
  return (
    <div className="inline-flex items-center gap-1">
      {startable && archived ? (
        <span className="px-1 text-[12px] text-subtle">{bot!.name} is archived</span>
      ) : startable ? (
        <ActionHint reason={startReason}>
          <Button
            size="sm"
            loading={startingHere}
            disabled={!!unavailable || alreadyStarting}
            onClick={() => !alreadyStarting && start.mutate(c.botId)}
          >
            Start
          </Button>
        </ActionHint>
      ) : canOperate(c) ? (
        <Button size="sm" onClick={() => onStop(c)}>
          Stop
        </Button>
      ) : null}
      <Menu
        trigger={
          <IconButton label={`More actions for ${c.name}`} size="sm">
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
  const startingBots = useStartingBots();
  const start = useMutation({
    ...oneShot,
    mutationKey: START_COMPUTER_KEY,
    mutationFn: (id: string) => api.computers.start(id),
    onSuccess: (c) => toast.success(`${c.name} is running.`),
    onSettled: () => void client.invalidateQueries({ queryKey: qk.computers.all }),
  });
  const alreadyStarting = !!chosen && startingBots.has(chosen.id);
  const startingHint = alreadyStarting && !(start.isPending && start.variables === chosen.id) && `${chosen.name} is already starting`;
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
          <ActionHint reason={startingHint}>
            <Button
              variant="primary"
              disabled={!chosen || alreadyStarting}
              loading={start.isPending}
              onClick={() => chosen && !alreadyStarting && start.mutate(chosen.id, { onSuccess: onClose })}
            >
              Start
            </Button>
          </ActionHint>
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
  settled: boolean;
}
/** What "Stop all idle" did, computer by computer, for the summary. */
interface StopReport {
  kind: "done";
  stopped: number;
  already: string[];
  skipped: string[];
  policyChanged: string[];
  unconfirmed: string[];
  failed: string[];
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
      const [list, policy] = await Promise.all([api.computers.list({ signal }), api.coordinator.policy({ signal })]);
      // Refetched rather than written: this answer may be older than one already cached.
      void client.invalidateQueries({ queryKey: qk.computers.policy });
      signal.throwIfAborted();
      if (policy.snapshotOnShutdown !== snapshot) return { kind: "policy-changed" as const, snapshotOnShutdown: policy.snapshotOnShutdown };
      const now = new Map(list.items.map((c) => [c.id, c]));
      const targets = computers.filter((c) => now.get(c.id)?.state === "idle");
      const skipped = computers.filter((c) => !targets.includes(c)).map((c) => c.name);
      // Sent together; each is checked against Cancel as it goes, so no stop leaves after it.
      // The coordinator checks the same two things again when it accepts each stop, so a
      // change after the reads above refuses that stop instead of acting on stale facts.
      const results = await Promise.allSettled(
        targets.map((c) => {
          signal.throwIfAborted();
          attempt.sent = true;
          return api.computers.stop(c.id, { snapshot, expect: { state: ["idle"], snapshotOnShutdown: snapshot } });
        }),
      );
      const report: StopReport = { kind: "done", stopped: 0, already: [], skipped, policyChanged: [], unconfirmed: [], failed: [] };
      results.forEach((r, i) => {
        const { name, id } = targets[i]!;
        if (r.status === "fulfilled") {
          // Only an answer showing this request stopped it (with a snapshot, if asked) counts.
          const verdict = stopVerdict(r.value, snapshot, now.get(id)?.lastSnapshot?.key);
          if (verdict.kind === "stopped") report.stopped++;
          else if (verdict.kind === "already") report.already.push(name);
          else report.failed.push(verdict.message);
          return;
        }
        const err = r.reason;
        if (err instanceof ApiError && err.code === "state_changed") report.skipped.push(name);
        else if (err instanceof ApiError && err.code === "policy_changed") report.policyChanged.push(name);
        // No answer: the request may have reached the coordinator and stopped it.
        else if (answerLost(err)) report.unconfirmed.push(name);
        else report.failed.push(`${name}: ${errorMessage(err)}`);
      });
      return report;
    },
    onSuccess: (r) => {
      if (r.kind !== "done") return;
      const { stopped, already, skipped, policyChanged, unconfirmed, failed } = r;
      const list = (names: string[]) => names.join(", ");
      const parts = [
        // A failure can follow a poweroff (its snapshot failed), so "none stopped" is said only when none could have.
        stopped ? `Stopped ${stopped} idle computer${stopped === 1 ? "" : "s"}.` : unconfirmed.length || failed.length ? "No stop finished as asked." : "No computers stopped.",
        already.length ? `Already stopped: ${list(already)}.` : "",
        skipped.length ? `Left alone because no longer idle: ${list(skipped)}.` : "",
        policyChanged.length ? `Not stopped because the snapshot policy changed: ${list(policyChanged)}.` : "",
        unconfirmed.length ? `No answer from the server for ${list(unconfirmed)}, so ${unconfirmed.length === 1 ? "it" : "they"} may have stopped.` : "",
        failed.length ? `Did not stop: ${failed.join(" ")}` : "",
      ].filter(Boolean);
      if (failed.length || unconfirmed.length) toast.error(parts.join(" "));
      else if (parts.length > 1 || !stopped) toast.show(parts.join(" "), "info");
      else toast.success(parts[0]);
    },
    onSettled: (_r, _e, { attempt }) => {
      attempt.settled = true;
      void client.invalidateQueries({ queryKey: qk.computers.all });
    },
  });
  const press = () => {
    // A second press before the button shows it is busy would start a second attempt
    // that Cancel could no longer reach.
    if (attempt.current && !attempt.current.settled) return;
    const a: StopAttempt = { controller: new AbortController(), sent: false, settled: false };
    attempt.current = a;
    setNotice(null);
    stopAll.mutate(
      { computers: idle.map(({ id, name }) => ({ id, name })), snapshot, attempt: a },
      { onSuccess: (r) => (r.kind === "done" ? onClose() : setNotice(policyChangedNotice(r.snapshotOnShutdown))) },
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
      description={snapshot ? "Each one saves a snapshot first, as the policy says." : "The policy has snapshots off, so no snapshot is saved."}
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
