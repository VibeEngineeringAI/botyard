import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { Bot, BotGlyph, Computer } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { BotAvatar, Button, Checkbox, Field, Input, Mono, Pill, Select, StatusPill, Switch, glyphPaths } from "../../ui/index.ts";
import { describeSeconds } from "../../ui/DurationInput.tsx";
import { BOT_COLORS, BOT_GLYPHS, DISK_CHOICES, KNOWN_TOOLS, MEMORY_CHOICES } from "./botForm.ts";
import { ChipsInput, FormCard, Pair, ToggleRow, type SectionProps } from "./parts.tsx";

/**
 * What the bot is for. Nobody types a bot's instructions: it asks its manager
 * what they need in chat, and Botyard writes the instructions from the answers.
 */
export function PurposeSection({
  bot,
  canManage,
  showInstructions,
  confirming,
  onConfirm,
  onRestart,
  onCancelRestart,
  restarting,
  restartPaused,
  restartSending,
}: {
  bot: Bot;
  canManage: boolean;
  /** Admins may read the instructions Botyard wrote. */
  showInstructions: boolean;
  confirming: boolean;
  onConfirm: () => void;
  onRestart: () => void;
  onCancelRestart: () => void;
  restarting: boolean;
  restartPaused: boolean;
  restartSending: boolean;
}) {
  const setup = bot.setup;
  const pending = setup?.state === "pending";
  const instructions = showInstructions ? (bot as Partial<Pick<Bot, "instructions">>).instructions?.trim() : undefined;
  return (
    <FormCard title="What it does" aside={pending ? <Pill tone="busy">Setting up</Pill> : undefined}>
      {pending ? (
        <p className="m-0 text-[14px]">
          {bot.name} hasn&rsquo;t been told what it&rsquo;s for yet. {canManage ? "Message it and it will ask what you need." : "The person who created it has to tell it, in a chat with it."}
        </p>
      ) : (
        <p className="m-0 text-[14px]">{setup?.purpose || bot.role || "No description yet."}</p>
      )}
      <p className="m-0 text-[12px] text-subtle">
        Nobody writes a bot&rsquo;s instructions by hand. It asks what you need, and its instructions are written from your answers. Tell it about a lasting change in chat and they are updated.
        {setup?.updatedAt && !pending ? ` Last written ${new Date(setup.updatedAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}.` : ""}
      </p>
      {canManage && !pending && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {confirming ? (
              <>
                <span className="text-[13px]">It forgets what it is for and asks again. Its chats and files stay.</span>
                <Button variant="danger" size="sm" loading={restarting} onClick={onRestart}>
                  Start again
                </Button>
                <Button variant="ghost" size="sm" disabled={restartSending} onClick={onCancelRestart}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button size="sm" loading={restarting} onClick={onConfirm}>
                Start setup again
              </Button>
            )}
          </div>
          {confirming && restartPaused && (
            <p role="status" className="m-0 text-[13px] text-subtle">
              You're offline. {bot.name} will restart setup when you're back online. Cancel to keep it as it is.
            </p>
          )}
        </div>
      )}
      {instructions && (
        <details className="rounded-control border border-line">
          <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">Instructions Botyard wrote (admins only)</summary>
          <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-line px-3 py-2.5 font-mono text-[12px] leading-relaxed">{instructions}</pre>
        </details>
      )}
    </FormCard>
  );
}

export function IdentitySection({ draft, update, errors }: SectionProps) {
  return (
    <FormCard title="Identity">
      <div className="flex items-center gap-3 rounded-control bg-sunken p-3" aria-live="polite">
        <BotAvatar color={draft.color} glyph={draft.glyph} size="lg" label={`Avatar preview: ${draft.glyph} on ${draft.color}`} />
        <div className="flex min-w-0 flex-col">
          <strong className="truncate font-display text-[16px] font-semibold">{draft.name.trim() || "Unnamed bot"}</strong>
          <span className="truncate text-[13px] text-subtle">{draft.role.trim() || "No role yet"}</span>
        </div>
      </div>
      <Pair>
        <Field label="Name" hint="How you and other bots address it. Must be unique." error={errors.name}>
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              maxLength={40}
              value={draft.name}
              onChange={(e) => update((d) => ({ ...d, name: e.target.value }))}
            />
          )}
        </Field>
        <Field label="Role" hint="One line shown under its name." error={errors.role}>
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              maxLength={80}
              placeholder="e.g. Research"
              value={draft.role}
              onChange={(e) => update((d) => ({ ...d, role: e.target.value }))}
            />
          )}
        </Field>
      </Pair>
      <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1.5 p-0 text-[13px] font-medium">Colour</legend>
        <div className="flex flex-wrap items-center gap-1.5">
          <div role="radiogroup" aria-label="Colour" className="flex flex-wrap gap-1.5">
            {BOT_COLORS.map((c) => (
              <Swatch key={c} color={c} checked={draft.color.toUpperCase() === c} onSelect={() => update((d) => ({ ...d, color: c }))} />
            ))}
          </div>
          <label className="relative inline-flex h-8 items-center gap-1.5 rounded-control border border-line px-2 text-[12px] text-subtle hover:bg-sunken touch-target">
            <input
              type="color"
              aria-label="Custom colour"
              value={draft.color.toLowerCase()}
              onChange={(e) => update((d) => ({ ...d, color: e.target.value.toUpperCase() }))}
              className="size-5 cursor-pointer border-0 bg-transparent p-0"
            />
            <Mono>{draft.color.toUpperCase()}</Mono>
          </label>
        </div>
        <span className="text-[12px] text-subtle">The tile colour in chats and lists.</span>
        {errors.color && <span className="text-[12px] text-danger">{errors.color}</span>}
      </fieldset>
      <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1.5 p-0 text-[13px] font-medium">Glyph</legend>
        <div role="radiogroup" aria-label="Glyph" className="flex flex-wrap gap-1.5">
          {BOT_GLYPHS.map((g) => (
            <GlyphOption key={g} glyph={g} checked={draft.glyph === g} onSelect={() => update((d) => ({ ...d, glyph: g }))} />
          ))}
        </div>
        <span className="text-[12px] text-subtle">The mark on its tile, so bots with similar colours stay distinct.</span>
      </fieldset>
    </FormCard>
  );
}

export function Swatch({ color, checked, onSelect }: { color: string; checked: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-label={color}
      onClick={onSelect}
      className={cn("size-8 cursor-pointer rounded-control border-2 p-0.5 touch-target", checked ? "border-ink" : "border-transparent")}
    >
      <span className="block size-full rounded-[5px]" style={{ background: color }} />
    </button>
  );
}

export function GlyphOption({ glyph, checked, onSelect }: { glyph: BotGlyph; checked: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-label={glyph}
      title={glyph}
      onClick={onSelect}
      className={cn(
        "flex size-9 cursor-pointer items-center justify-center rounded-control border text-ink touch-target",
        checked ? "border-accent bg-sunken text-accent" : "border-line bg-surface hover:bg-sunken",
      )}
    >
      <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {glyphPaths[glyph]}
      </svg>
    </button>
  );
}

export function ComputerSection({ draft, update, errors, computer }: SectionProps & { computer?: Computer }) {
  const c = draft.computer;
  const set = (patch: Partial<typeof c>) => update((d) => ({ ...d, computer: { ...d.computer, ...patch } }));
  // The default idle stop comes from the coordinator policy, which members may read.
  const policy = useQuery({ queryKey: qk.computers.policy, queryFn: api.coordinator.policy, enabled: c.enabled });
  const idleDefault = policy.data ? ` (${describeSeconds(policy.data.idleTimeoutSeconds)})` : "";
  const memoryChoices = MEMORY_CHOICES.includes(c.memoryMiB as (typeof MEMORY_CHOICES)[number]) ? MEMORY_CHOICES : [...MEMORY_CHOICES, c.memoryMiB].sort((a, b) => a - b);
  // A disk only grows: sizes below the one the computer already has are left out, the current one always shown.
  const diskFloor = computer?.diskMiB ?? 0;
  const diskChoices = [...new Set([...DISK_CHOICES, c.diskMiB])].filter((d) => d >= diskFloor || d === c.diskMiB).sort((a, b) => a - b);
  return (
    <FormCard
      title="Computer"
      aside={
        computer ? (
          <span className="flex items-center gap-2">
            <Mono className="text-[13px]">{computer.name}</Mono>
            <StatusPill state={computer.state} />
          </span>
        ) : undefined
      }
    >
      <ToggleRow
        label="Give this bot a computer"
        hint="A small Linux VM where it can run commands and keep files."
        control={<Switch aria-label="Give this bot a computer" checked={c.enabled} onChange={(enabled) => set({ enabled })} />}
      />
      {c.enabled && (
        <>
          <ToggleRow
            label="Start it with the first message"
            hint="Off: it boots only when the bot first uses a computer tool."
            control={<Switch aria-label="Start it with the first message" checked={c.autoStart} onChange={(autoStart) => set({ autoStart })} />}
          />
          <ToggleRow
            label="Network access"
            hint="Lets the computer reach the internet. Turn off for untrusted work."
            control={<Switch aria-label="Network access" checked={c.network} onChange={(network) => set({ network })} />}
          />
          <Pair>
            <Field label="Shut down after idle (minutes)" hint={`Stops the computer after this many idle minutes. Empty uses the default${idleDefault}.`} error={errors.idle}>
              {({ id, describedBy, invalid }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  inputMode="decimal"
                  className="font-mono"
                  placeholder="Default"
                  value={c.idleMinutes}
                  onChange={(e) => set({ idleMinutes: e.target.value })}
                />
              )}
            </Field>
            <Field label="Memory" hint="RAM for the VM. More costs more host memory." error={errors.memory}>
              {({ id, describedBy }) => (
                <Select id={id} aria-describedby={describedBy} value={c.memoryMiB} onChange={(e) => set({ memoryMiB: Number(e.target.value) })}>
                  {memoryChoices.map((m) => (
                    <option key={m} value={m}>
                      {m >= 1024 ? `${m / 1024} GiB` : `${m} MiB`}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Disk" hint="Room for files and installed software. It grows at the next start; it cannot be made smaller." error={errors.disk}>
              {({ id, describedBy, invalid }) => (
                <Select id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={c.diskMiB} onChange={(e) => set({ diskMiB: Number(e.target.value) })}>
                  {diskChoices.map((d) => (
                    <option key={d} value={d}>
                      {d >= 1024 ? `${d / 1024} GiB` : `${d} MiB`}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Distro" hint="The Linux userland it boots into.">
              {({ id, describedBy }) => (
                <Select id={id} aria-describedby={describedBy} value={c.distro} onChange={(e) => set({ distro: e.target.value as typeof c.distro })}>
                  <option value="alpine">Alpine (small, fast to boot)</option>
                  <option value="debian">Debian (more packages)</option>
                  <option value="none">None (bare kernel)</option>
                </Select>
              )}
            </Field>
          </Pair>
        </>
      )}
    </FormCard>
  );
}

/** Where two bots of different creators stand, from this bot's side (`mine`) and the other's (`theirs`). */
export type Connection = "connected" | "asked" | "waiting" | "none";
export function connectionOf(mine: boolean, theirs: boolean): Connection {
  return mine && theirs ? "connected" : theirs ? "asked" : mine ? "waiting" : "none";
}
const CONNECTION_ORDER: Connection[] = ["asked", "connected", "waiting", "none"];

/**
 * What a connection row says, matching what `mayMessage` allows: an archived bot
 * neither sends nor answers, a workspace bot (no creator) is answered by an
 * admin, and a peer the viewer manages is answered by the viewer.
 */
export function connectionLabel(
  state: Connection,
  { botName, peer, selfArchived, viewerManagesPeer }: { botName: string; peer: Pick<Bot, "name" | "createdBy" | "archived">; selfArchived?: boolean; viewerManagesPeer?: boolean },
): string {
  if (peer.archived) return state === "connected" || state === "waiting" ? "Archived, so they can't talk" : "Archived";
  // Nothing can be answered for an archived bot: it is hidden from the other bot's details until restored.
  if (selfArchived && state !== "none") return `Paused while ${botName} is archived`;
  if (state === "connected") return "Connected";
  if (state === "asked") return `Wants to talk with ${botName}`;
  if (state === "waiting") {
    if (viewerManagesPeer) return `Tick ${botName} in ${peer.name}’s details too`;
    return peer.createdBy === undefined ? "Waiting for an admin" : "Waiting for its creator";
  }
  return "Not connected";
}

export function MessagingSection({
  draft,
  update,
  others,
  botName,
  self,
  creatorOf,
  managesPeer,
  focusRequests,
}: SectionProps & {
  others: Bot[];
  botName: string;
  /** The bot being edited; a new bot has no id yet and will be the viewer's. */
  self: { id?: string; createdBy?: string; archived?: unknown };
  /** A person's name, when the viewer may know it. */
  creatorOf?: (createdBy: string) => string | undefined;
  /** Whether the viewer may change that other bot (and so answer for it). */
  managesPeer?: (bot: Bot) => boolean;
  /** Opened from a bot's "requests" count: move keyboard focus to the first request. */
  focusRequests?: boolean;
}) {
  const mode = draft.canMessageAll ? "all" : "some";
  const own = others.filter((b) => b.createdBy === self.createdBy);
  const theirs = others
    .filter((b) => b.createdBy !== self.createdBy)
    .map((b) => ({ bot: b, state: connectionOf(draft.connectedBots.includes(b.id), !!self.id && (b.connectedBots ?? []).includes(self.id)) }))
    .sort((a, b) => CONNECTION_ORDER.indexOf(a.state) - CONNECTION_ORDER.indexOf(b.state) || a.bot.name.localeCompare(b.bot.name));
  const toggleConnection = (id: string) =>
    update((d) => ({ ...d, connectedBots: d.connectedBots.includes(id) ? d.connectedBots.filter((x) => x !== id) : [...d.connectedBots, id] }));
  const sectionRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusRequests) return;
    const root = sectionRef.current;
    // The first request's checkbox when it can be ticked; otherwise the list itself, so focus still lands here.
    const first = root?.querySelector<HTMLInputElement>("input[data-request]");
    const target = first && !first.disabled && !first.closest("fieldset[disabled]") ? first : root;
    target?.scrollIntoView?.({ block: "center" });
    target?.focus();
    // Only when arriving with the hash (also on the same bot's page): later edits must not pull focus back.
  }, [focusRequests]);
  return (
    <FormCard title={`Who ${botName} may message`}>
      <div role="radiogroup" aria-label="Who it may message" className="grid grid-cols-2 gap-1 rounded-control bg-sunken p-1">
        {(
          [
            ["all", "All bots"],
            ["some", "Only bots I pick"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={mode === value}
            onClick={() => update((d) => ({ ...d, canMessageAll: value === "all" }))}
            className={cn(
              "h-8 cursor-pointer rounded-[6px] text-[13px] font-medium touch-target",
              mode === value ? "bg-surface text-ink" : "text-subtle hover:text-ink",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="m-0 text-[12px] text-subtle">
        {draft.canMessageAll
          ? "It can hand work to any bot with the same creator, including ones added later."
          : "It can message only the bots with the same creator ticked below. None ticked means it works alone with them."}
      </p>
      {!draft.canMessageAll &&
        (own.length === 0 ? (
          <p className="m-0 text-[13px] text-subtle">There are no other bots with the same creator yet.</p>
        ) : (
          <fieldset className="m-0 flex flex-col border-0 p-0">
            <legend className="sr-only">Bots it may message</legend>
            {own.map((b) => {
              const on = draft.canMessage.includes(b.id);
              return (
                <label key={b.id} className="flex min-h-11 cursor-pointer items-center gap-2.5 border-b border-line last:border-b-0">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 cursor-pointer accent-(--accent)"
                    checked={on}
                    onChange={() =>
                      update((d) => ({ ...d, canMessage: on ? d.canMessage.filter((x) => x !== b.id) : [...d.canMessage, b.id] }))
                    }
                  />
                  <BotAvatar color={b.color} glyph={b.glyph} size="xs" className="size-6 rounded-[6px]" />
                  <span className="flex-1 truncate text-[14px]">{b.name}</span>
                  <span className="text-[12px] text-subtle">{on ? "Allowed" : "Not allowed"}</span>
                </label>
              );
            })}
          </fieldset>
        ))}
      <div ref={sectionRef} id="connections" tabIndex={-1} aria-label={focusRequests ? "Other people’s bots" : undefined} className="outline-none">
        {theirs.length > 0 ? (
          <fieldset className="m-0 mt-2 flex flex-col border-0 p-0">
            <legend className="mb-1 p-0 text-[13px] font-medium">Other people&rsquo;s bots</legend>
            <p className="m-0 mb-1 text-[12px] text-subtle">
              Bots of different creators talk only while both creators tick each other&rsquo;s bot. Either of you can stop it at any time by unticking it. A workspace bot&rsquo;s side is ticked by an admin, and an archived bot can&rsquo;t talk until it is restored.
            </p>
            {theirs.map(({ bot: b, state }) => {
              const owner = b.createdBy === undefined ? "Workspace bot, run by admins" : (creatorOf?.(b.createdBy) ?? "Someone else’s bot");
              const tone = b.archived || self.archived ? "text-subtle" : state === "asked" ? "font-medium text-accent" : state === "connected" ? "text-ready" : "text-subtle";
              return (
                <label key={b.id} className="flex min-h-11 cursor-pointer items-center gap-2.5 border-b border-line last:border-b-0">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 cursor-pointer accent-(--accent)"
                    checked={state === "connected" || state === "waiting"}
                    data-request={state === "asked" && !b.archived ? "" : undefined}
                    onChange={() => toggleConnection(b.id)}
                  />
                  <BotAvatar color={b.color} glyph={b.glyph} size="xs" className={cn("size-6 rounded-[6px]", b.archived && "opacity-50")} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[14px]">{b.name}</span>
                    <span className="truncate text-[12px] text-subtle">{owner}</span>
                  </span>
                  <span className={cn("shrink-0 text-right text-[12px]", tone)}>
                    {connectionLabel(state, { botName, peer: b, selfArchived: !!self.archived, viewerManagesPeer: managesPeer?.(b) })}
                  </span>
                </label>
              );
            })}
          </fieldset>
        ) : (
          focusRequests && <p className="m-0 mt-2 text-[13px] text-subtle">No other people&rsquo;s bots are asking to talk with {botName} now.</p>
        )}
      </div>
    </FormCard>
  );
}

export function ApprovalsSection({ draft, update }: SectionProps) {
  const known = new Set(KNOWN_TOOLS.map((t) => t.name));
  const custom = draft.requireApprovalFor.filter((t) => !known.has(t));
  const toggle = (name: string) =>
    update((d) => ({
      ...d,
      requireApprovalFor: d.requireApprovalFor.includes(name) ? d.requireApprovalFor.filter((x) => x !== name) : [...d.requireApprovalFor, name],
    }));
  return (
    <FormCard title="Ask before using">
      <p className="m-0 text-[12px] text-subtle">The bot pauses and asks you in the chat before it calls any tool ticked here.</p>
      <div className="flex flex-col gap-1">
        {KNOWN_TOOLS.map((t) => (
          <Checkbox
            key={t.name}
            className="min-h-11 items-center"
            checked={draft.requireApprovalFor.includes(t.name)}
            onChange={() => toggle(t.name)}
            label={<Mono className="text-[13px]">{t.name}</Mono>}
            description={t.description}
          />
        ))}
      </div>
      <Field label="Other tools" hint="Exact tool names, e.g. mcp_github__create_issue for an MCP tool. Enter adds one.">
        {({ id, describedBy }) => (
          <ChipsInput
            id={id}
            describedBy={describedBy}
            values={custom}
            placeholder="tool_name"
            onChange={(next) => update((d) => ({ ...d, requireApprovalFor: [...d.requireApprovalFor.filter((t) => known.has(t)), ...next] }))}
          />
        )}
      </Field>
    </FormCard>
  );
}
