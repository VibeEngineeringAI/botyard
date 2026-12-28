import { BotBuddy } from "../../ui/BotBuddy.tsx";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import type { ApprovalAction, ApprovalCondition, ApprovalProfile, ApprovalRule, ApprovalScope, Bot, BotGlyph, Computer } from "@botyard/core";
import { LIVE_PROVIDER_DEFAULTS } from "@botyard/core/rules";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { BotAvatar, Button, Checkbox, Field, Icon, Input, Mono, Pill, Select, StatusPill, Switch, Textarea } from "../../ui/index.ts";
import { describeSeconds } from "../../ui/DurationInput.tsx";
import { BOT_COLORS, BOT_GLYPHS, DISK_CHOICES, KNOWN_TOOLS, MAX_APPROVAL_RULES, MEMORY_CHOICES } from "./botForm.ts";
import { ChipsInput, FormCard, Pair, ToggleRow, type SectionProps } from "./parts.tsx";
import { formatDate } from "../../lib/time.ts";

function sourceLabel(source: NonNullable<Bot["setup"]>["source"]): string | undefined {
  switch (source) {
    case "setup":
      return "written from setup";
    case "review":
      return "updated by chat review";
    case "admin":
      return "edited by an admin";
    case "manager":
      return "edited manually";
    case "seed":
      return "seeded";
    default:
      return undefined;
  }
}

/**
 * What the bot is for, reconciled with the server's `BOTYARD_REVIEW_REWRITE_INSTRUCTIONS` flag.
 * Bot managers (creator or admin) can inspect and directly edit standing instructions and purpose,
 * restart guided setup, or open the bot's shared memory. Non-managers see only the public purpose.
 */
export function PurposeSection({
  bot,
  canManage,
  mayManageBot = canManage,
  archived = Boolean(bot.archived),
  showInstructions,
  autoRewriteInstructions,
  featuresError = false,
  onRetryFeatures,
  confirming,
  onConfirm,
  onRestart,
  onCancelRestart,
  restarting,
  restartPaused,
  restartSending,
  onSaveInstructions,
  savingInstructions = false,
  instructionsSavedSeq = 0,
  instructionsError = null,
  instructionsConflict = false,
  instructionsPaused = false,
  onCancelSaveInstructions,
  onReloadInstructions,
  onInstructionsDirty,
}: {
  bot: Bot;
  /** True when the viewer may edit this bot now (manager and not archived). */
  canManage: boolean;
  /** True when the viewer is the bot's creator or an admin (even if currently archived). */
  mayManageBot?: boolean;
  /** True when the bot is currently archived. */
  archived?: boolean;
  /** True when the viewer may read standing instructions (bot creator or admin). */
  showInstructions: boolean;
  /** Reflects `BOTYARD_REVIEW_REWRITE_INSTRUCTIONS=1` on the server; undefined while unknown/loading. */
  autoRewriteInstructions?: boolean;
  featuresError?: boolean;
  onRetryFeatures?: () => void;
  confirming: boolean;
  onConfirm: () => void;
  onRestart: () => void;
  onCancelRestart: () => void;
  restarting: boolean;
  restartPaused: boolean;
  restartSending: boolean;
  onSaveInstructions?: (input: { instructions: string; purpose: string; ifSetupRevision: number }) => void;
  savingInstructions?: boolean;
  /** Incremented by the parent only when `onSaveInstructions` itself succeeds. */
  instructionsSavedSeq?: number;
  instructionsError?: string | null;
  instructionsConflict?: boolean;
  instructionsPaused?: boolean;
  onCancelSaveInstructions?: () => void;
  onReloadInstructions?: () => void;
  /** Told when the open instructions editor gains or loses unsaved changes. */
  onInstructionsDirty?: (dirty: boolean) => void;
}) {
  const setup = bot.setup;
  const pending = setup?.state === "pending";
  const currentRevision = setup?.revision ?? 0;
  const rawInstructions = showInstructions ? ((bot as Partial<Pick<Bot, "instructions">>).instructions ?? "") : "";
  const instructions = rawInstructions.trim();

  const [editing, setEditing] = useState(false);
  const [editBaseRevision, setEditBaseRevision] = useState(currentRevision);
  const [draftInstructions, setDraftInstructions] = useState(rawInstructions);
  const [draftPurpose, setDraftPurpose] = useState(setup?.purpose ?? "");

  useEffect(() => {
    if (!editing) {
      setDraftInstructions(rawInstructions);
      setDraftPurpose(setup?.purpose ?? "");
      setEditBaseRevision(currentRevision);
    }
  }, [rawInstructions, setup?.purpose, currentRevision, editing]);

  const dirtyInstructions = draftInstructions !== rawInstructions || draftPurpose.trim() !== (setup?.purpose ?? "").trim();
  const unsavedInstructions = canManage && editing && dirtyInstructions;
  useEffect(() => {
    onInstructionsDirty?.(unsavedInstructions);
    return () => onInstructionsDirty?.(false);
  }, [unsavedInstructions, onInstructionsDirty]);
  const changedElsewhere = editing && currentRevision !== editBaseRevision;

  const startEditing = () => {
    setDraftInstructions(rawInstructions);
    setDraftPurpose(setup?.purpose ?? "");
    setEditBaseRevision(currentRevision);
    setEditing(true);
  };

  const loadLatestIntoDraft = () => {
    onReloadInstructions?.();
    setDraftInstructions(rawInstructions);
    setDraftPurpose(setup?.purpose ?? "");
    setEditBaseRevision(currentRevision);
  };

  const cancelEditing = () => {
    onCancelSaveInstructions?.();
    setDraftInstructions(rawInstructions);
    setDraftPurpose(setup?.purpose ?? "");
    setEditBaseRevision(currentRevision);
    setEditing(false);
  };

  const saveEdit = () => {
    if (!onSaveInstructions || !dirtyInstructions) return;
    onSaveInstructions({
      instructions: draftInstructions,
      purpose: draftPurpose.trim(),
      ifSetupRevision: editBaseRevision,
    });
  };

  // Close editor only when our own instructions save succeeds (not on unrelated bot.updatedAt changes).
  const prevSavedSeq = useRef(instructionsSavedSeq);
  useEffect(() => {
    if (instructionsSavedSeq !== prevSavedSeq.current) {
      prevSavedSeq.current = instructionsSavedSeq;
      setEditing(false);
    }
  }, [instructionsSavedSeq]);

  const metaBits: string[] = [];
  if (setup?.revision && !pending) metaBits.push(`Revision ${setup.revision}`);
  const src = setup?.source ? sourceLabel(setup.source) : undefined;
  if (src && !pending) metaBits.push(src);
  if (setup?.updatedAt && !pending) {
    metaBits.push(`Last updated ${formatDate(setup.updatedAt, { style: "medium" })}`);
  }

  const rewriteCopy = (() => {
    if (archived && mayManageBot) {
      if (autoRewriteInstructions === true) {
        return "This bot is archived. Restore it to edit standing instructions or bot memory, or let automatic chat reviews update them.";
      }
      if (autoRewriteInstructions === false) {
        return "This bot is archived. Automatic instruction updates from chat are off on this server — restore it to edit standing instructions or bot memory.";
      }
      return "This bot is archived. Restore it to edit standing instructions or bot memory.";
    }
    if (autoRewriteInstructions === true) {
      return canManage
        ? "Initial instructions come from setup chat, and automatic chat reviews are on for this server when you ask for a lasting change in a direct chat. You can also inspect and edit standing instructions below."
        : "Initial instructions come from setup, and automatic chat reviews can update them from its manager’s direct chats.";
    }
    if (autoRewriteInstructions === false) {
      return canManage
        ? "Initial instructions come from setup chat. Automatic instruction updates from chat are off on this server — edit standing instructions below, or save lasting facts in Bot memory."
        : "Initial instructions come from setup. Automatic instruction updates from chat are off on this server; only this bot’s creator or an admin can edit them.";
    }
    return canManage
      ? "Initial instructions come from setup chat. You can inspect and edit standing instructions below, or save lasting facts in Bot memory."
      : "Initial instructions come from setup. Only this bot’s creator or an admin can edit standing instructions.";
  })();

  return (
    <FormCard title="What it does" aside={pending ? <Pill tone="busy">Setting up</Pill> : undefined}>
      {pending ? (
        <p className="m-0 text-[14px]">
          {bot.name} hasn&rsquo;t been told what it&rsquo;s for yet.{" "}
          {canManage
            ? "Message it and it will ask what you need, or write its standing instructions below."
            : archived && mayManageBot
              ? "Restore this bot to finish setting it up."
              : "The person who created it has to set it up."}
        </p>
      ) : (
        <p className="m-0 text-[14px]">{setup?.purpose || bot.role || "No description yet."}</p>
      )}
      <p className="m-0 text-[12px] text-subtle">
        {rewriteCopy}
        {metaBits.length > 0 ? ` ${metaBits.join(" · ")}.` : ""}
        {featuresError && onRetryFeatures && (
          <>
            {" "}
            <button type="button" onClick={onRetryFeatures} className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-accent underline">
              Retry server capability check
            </button>
          </>
        )}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        {canManage && onSaveInstructions && !editing && (
          <Button size="sm" variant="secondary" onClick={startEditing}>
            {instructions ? "Edit instructions" : "Write instructions"}
          </Button>
        )}
        <Link
          to="/memory"
          search={{ scope: "bot", botId: bot.id }}
          className="inline-flex h-8 items-center gap-1.5 rounded-control border border-line bg-surface px-3 text-[13px] font-medium text-ink hover:bg-sunken hover:no-underline"
        >
          <Icon.Brain size={14} />
          {canManage ? "Manage bot memory" : "View bot memory"}
        </Link>
        {canManage && !pending && !editing && (
          confirming ? (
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
            <Button size="sm" variant="ghost" loading={restarting} onClick={onConfirm}>
              Start setup again
            </Button>
          )
        )}
      </div>

      {confirming && restartPaused && (
        <p role="status" className="m-0 text-[13px] text-subtle">
          You're offline. {bot.name} will restart setup when you're back online. Cancel to keep it as it is.
        </p>
      )}

      {showInstructions && editing && canManage && onSaveInstructions && (
        <div className="flex flex-col gap-3 rounded-control border border-line bg-sunken p-3.5">
          {changedElsewhere && !instructionsError && (
            <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-surface px-3 py-2 text-[13px] text-ink">
              <span>Standing instructions were updated elsewhere (revision {currentRevision}). Your draft is still here.</span>
              <Button size="sm" variant="secondary" onClick={loadLatestIntoDraft}>
                Load latest
              </Button>
            </div>
          )}
          {instructionsError && (
            <div role="alert" className="flex flex-col gap-2 rounded-control border border-danger bg-surface px-3 py-2 text-[13px] text-danger">
              <div className="flex items-start gap-2">
                <Icon.Alert size={15} className="mt-0.5 shrink-0" />
                <span>{instructionsError}</span>
              </div>
              {instructionsConflict && (
                <div>
                  <Button size="sm" variant="secondary" onClick={loadLatestIntoDraft}>
                    Load latest
                  </Button>
                </div>
              )}
            </div>
          )}
          {instructionsPaused && (
            <p role="status" className="m-0 text-[13px] text-subtle">
              You're offline. Your instruction changes will save when you're back online. Cancel to keep editing.
            </p>
          )}
          <Field label="Public summary" hint="One or two sentences shown to everyone who uses this bot (optional).">
            {({ id, describedBy }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                maxLength={400}
                placeholder="e.g. Researches product questions and cites primary sources."
                value={draftPurpose}
                onChange={(e) => setDraftPurpose(e.target.value)}
              />
            )}
          </Field>
          <Field
            label="Standing instructions"
            hint={`Sent at the start of every conversation (${draftInstructions.length.toLocaleString("en")} / 20,000). Clear to return to setup.`}
          >
            {({ id, describedBy }) => (
              <Textarea
                id={id}
                aria-describedby={describedBy}
                rows={8}
                maxLength={20_000}
                className="font-mono text-[12.5px] leading-relaxed"
                placeholder="Describe what this bot does, how it should answer, and any standing rules."
                value={draftInstructions}
                onChange={(e) => setDraftInstructions(e.target.value)}
              />
            )}
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              loading={savingInstructions}
              disabled={!dirtyInstructions}
              onClick={saveEdit}
            >
              Save instructions
            </Button>
            <Button size="sm" variant="ghost" disabled={savingInstructions && !instructionsPaused} onClick={cancelEditing}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {showInstructions && !editing && instructions && (
        <details className="rounded-control border border-line">
          <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">Standing instructions</summary>
          <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-line px-3 py-2.5 font-mono text-[12px] leading-relaxed">
            {instructions}
          </pre>
        </details>
      )}
    </FormCard>
  );
}

export function IdentitySection({ draft, update, errors }: SectionProps) {
  const pictureId = useId();
  return (
    <FormCard title="Identity">
      <div className="flex items-center gap-3 rounded-control bg-sunken p-3" aria-live="polite">
        <PicturePreview draft={draft} />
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
      <fieldset className="@container min-w-0 m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1.5 p-0 text-[13px] font-medium">Colour</legend>
        <div className="flex flex-wrap items-center gap-1.5">
          <div role="radiogroup" aria-label="Colour" className="grid w-fit grid-cols-4 gap-1.5 @min-[400px]:grid-cols-8">
            {BOT_COLORS.map((c) => (
              <Swatch key={c} group={pictureId} color={c} checked={draft.color.toUpperCase() === c} onSelect={() => update((d) => ({ ...d, color: c }))} />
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
        <span className="text-[12px] text-subtle">Your bot’s colour in chats and lists.</span>
        {errors.color && <span className="text-[12px] text-danger">{errors.color}</span>}
      </fieldset>
      <fieldset className="@container min-w-0 m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1.5 p-0 text-[13px] font-medium">Shape</legend>
        <div role="radiogroup" aria-label="Shape" className="grid w-fit grid-cols-4 gap-1.5 @min-[400px]:grid-cols-8">
          {BOT_GLYPHS.map((g) => (
            <GlyphOption key={g} group={pictureId} name={draft.name} color={draft.color} glyph={g} checked={draft.glyph === g} onSelect={() => update((d) => ({ ...d, glyph: g }))} />
          ))}
        </div>
        <span className="text-[12px] text-subtle">Each shape gives your bot a headpiece and a matching badge.</span>
      </fieldset>
    </FormCard>
  );
}

interface PictureChoice {
  group: string;
  checked: boolean;
  onSelect: () => void;
}

const colourNames: Record<(typeof BOT_COLORS)[number], string> = {
  "#3867C8": "Blue",
  "#16856B": "Green",
  "#B95528": "Burnt orange",
  "#854FB2": "Purple",
  "#B43567": "Raspberry",
  "#267F94": "Teal",
  "#927018": "Ochre",
  "#586274": "Slate grey",
};

const shapeNames: Record<BotGlyph, string> = {
  circle: "Antenna, circle badge",
  triangle: "Pointed ears, triangle badge",
  square: "Square ears, square badge",
  hex: "Twin antennae, hexagon badge",
  bars: "Crest, bars badge",
  diamond: "Crown, diamond badge",
  ring: "Halo, ring badge",
  cross: "Sprout, cross badge",
};

export function PicturePreview({ draft }: Pick<SectionProps, "draft">) {
  const preset = BOT_COLORS.find((color) => color === draft.color.toUpperCase());
  const colour = preset ? colourNames[preset] : draft.color;
  return (
    <BotBuddy
      key={draft.glyph}
      name={draft.name}
      color={draft.color}
      glyph={draft.glyph}
      size={48}
      mood="hello"
      label={`${colour} bot, ${shapeNames[draft.glyph].toLowerCase()}`}
    />
  );
}

export function Swatch({ group, color, checked, onSelect }: PictureChoice & { color: (typeof BOT_COLORS)[number] }) {
  return (
    <label className="relative cursor-pointer" title={`${colourNames[color]} (${color})`}>
      <input type="radio" name={`${group}-color`} aria-label={colourNames[color]} checked={checked} onChange={onSelect} className="peer sr-only" />
      <span className="flex size-8 rounded-control border-2 border-transparent p-0.5 peer-checked:border-ink peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent touch-target">
        <span className="block size-full rounded-[5px]" style={{ background: color }} />
      </span>
    </label>
  );
}

export function GlyphOption({ group, name, color, glyph, checked, onSelect }: PictureChoice & { name: string; color: string; glyph: BotGlyph }) {
  return (
    <label className="relative cursor-pointer" title={shapeNames[glyph]}>
      <input type="radio" name={`${group}-shape`} aria-label={shapeNames[glyph]} checked={checked} onChange={onSelect} className="peer sr-only" />
      <span className="flex size-11 items-center justify-center rounded-control border border-line bg-surface hover:bg-sunken peer-checked:border-accent peer-checked:bg-sunken peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">
        <BotBuddy name={name} color={color} glyph={glyph} size={34} />
      </span>
    </label>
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
  /** Opened from a request under "Needs you": move keyboard focus to the first request. */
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

  const addRule = () =>
    update((d) => {
      if (d.approvalRules.length >= MAX_APPROVAL_RULES) return d;
      return {
        ...d,
        approvalRules: [
          ...d.approvalRules,
          {
            id: `rule_${Date.now().toString(36)}_${d.approvalRules.length + 1}`,
            tool: "mcp_*",
            scope: "background",
            action: "ask",
            condition: { kind: "always" },
          },
        ],
      };
    });

  const updateRule = (index: number, patch: Partial<ApprovalRule>) =>
    update((d) => ({
      ...d,
      approvalRules: d.approvalRules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    }));

  const removeRule = (index: number) =>
    update((d) => ({
      ...d,
      approvalRules: d.approvalRules.filter((_, i) => i !== index),
    }));

  return (
    <FormCard title="Ask before using">
      <p className="m-0 text-[12px] text-subtle">The bot pauses and asks you before calling any tool ticked here (in chat or during routines and webhooks).</p>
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
      <div className="flex flex-col gap-3 border-t border-line pt-3">
        <Field
          label="Background run approval profile"
          hint="Applies during routines and webhooks. Guarded asks before shell commands (computer_exec), file writes (computer_write_file), bot messaging, and MCP tools."
        >
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              value={draft.backgroundApprovalProfile}
              onChange={(e) => update((d) => ({ ...d, backgroundApprovalProfile: e.target.value as ApprovalProfile }))}
            >
              <option value="bot_default">Bot default (use ticked tools and rules)</option>
              <option value="guarded">Guarded (shell, file writes, bot messaging &amp; MCP)</option>
              <option value="strict">Strict (require approval for all side-effecting tools)</option>
            </Select>
          )}
        </Field>
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium">Approval rules</span>
            <Button
              size="sm"
              variant="secondary"
              type="button"
              disabled={draft.approvalRules.length >= MAX_APPROVAL_RULES}
              title={draft.approvalRules.length >= MAX_APPROVAL_RULES ? `Maximum ${MAX_APPROVAL_RULES} rules` : undefined}
              onClick={addRule}
            >
              Add rule
            </Button>
          </div>
          <p className="m-0 text-[12px] text-subtle">
            Rules match tool names (with * wildcards) by context, file path prefix, or MCP URL hosts. Most restrictive matching rule wins (deny &gt; ask &gt; allow).
          </p>
          {draft.approvalRules.map((rule, idx) => (
            <div key={rule.id} className="flex flex-col gap-2 rounded-control border border-line bg-sunken p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input
                  aria-label={`Rule ${idx + 1} tool pattern`}
                  className="font-mono text-[12.5px]"
                  maxLength={80}
                  placeholder="mcp_github__*"
                  value={rule.tool}
                  onChange={(e) => updateRule(idx, { tool: e.target.value })}
                />
                <Select
                  aria-label={`Rule ${idx + 1} scope`}
                  value={rule.scope}
                  onChange={(e) => updateRule(idx, { scope: e.target.value as ApprovalScope })}
                >
                  <option value="all">All contexts</option>
                  <option value="background">Background runs</option>
                  <option value="webhook">Webhooks</option>
                  <option value="interactive">Interactive chat</option>
                </Select>
                <Select
                  aria-label={`Rule ${idx + 1} condition`}
                  value={rule.condition.kind}
                  onChange={(e) => {
                    const kind = e.target.value;
                    const cond: ApprovalCondition =
                      kind === "path"
                        ? { kind: "path", prefixes: ["/workspace/"] }
                        : kind === "mcp"
                          ? { kind: "mcp", urlHosts: ["example.com"] }
                          : { kind: "always" };
                    updateRule(idx, { condition: cond });
                  }}
                >
                  <option value="always">Always</option>
                  <option value="path">File path prefix</option>
                  <option value="mcp">MCP URL hosts</option>
                </Select>
                <div className="flex gap-2">
                  <Select
                    aria-label={`Rule ${idx + 1} action`}
                    className="flex-1"
                    value={rule.action}
                    onChange={(e) => updateRule(idx, { action: e.target.value as ApprovalAction })}
                  >
                    <option value="ask">Ask</option>
                    <option value="deny">Deny</option>
                    <option value="allow">Allow</option>
                  </Select>
                  <Button size="sm" variant="ghost" type="button" aria-label={`Remove rule ${idx + 1}`} onClick={() => removeRule(idx)}>
                    Remove
                  </Button>
                </div>
              </div>
              {rule.condition.kind === "path" && (
                <CommaListInput
                  ariaLabel={`Rule ${idx + 1} path prefixes`}
                  placeholder="/workspace/notes/, /tmp/"
                  values={rule.condition.prefixes}
                  fallback={["/workspace/"]}
                  onCommit={(prefixes) =>
                    updateRule(idx, {
                      condition: { kind: "path", prefixes },
                    })
                  }
                />
              )}
              {rule.condition.kind === "mcp" && (
                <CommaListInput
                  ariaLabel={`Rule ${idx + 1} MCP URL hosts`}
                  placeholder="api.github.com, hooks.slack.com"
                  values={rule.condition.urlHosts ?? []}
                  onCommit={(urlHosts) => {
                    const prev = rule.condition.kind === "mcp" ? rule.condition : { kind: "mcp" as const };
                    const nextCond: ApprovalCondition = {
                      kind: "mcp",
                      ...(prev.argValues ? { argValues: prev.argValues } : {}),
                      ...(urlHosts.length > 0 ? { urlHosts } : {}),
                    };
                    updateRule(idx, { condition: nextCond });
                  }}
                />
              )}
            </div>
          ))}
        </div>
      </div>
    </FormCard>
  );
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Comma-separated input that commits on change while preserving local text (such as trailing commas) as the user types. */
function CommaListInput({
  ariaLabel,
  placeholder,
  values,
  fallback,
  onCommit,
}: {
  ariaLabel: string;
  placeholder: string;
  values: string[];
  fallback?: string[];
  onCommit: (next: string[]) => void;
}) {
  const joined = values.join(", ");
  const [text, setText] = useState(joined);
  const lastCommitted = useRef(joined);

  useEffect(() => {
    if (joined !== lastCommitted.current) {
      lastCommitted.current = joined;
      setText(joined);
    }
  }, [joined]);

  const handleChange = (raw: string) => {
    setText(raw);
    const parsed = parseCommaList(raw);
    const next = parsed.length > 0 ? parsed : (fallback ?? []);
    const normalized = next.join(", ");
    if (normalized !== lastCommitted.current) {
      lastCommitted.current = normalized;
      onCommit(next);
    }
  };

  const handleBlur = (raw: string) => {
    const parsed = parseCommaList(raw);
    const next = parsed.length > 0 ? parsed : (fallback ?? []);
    const normalized = next.join(", ");
    lastCommitted.current = normalized;
    setText(normalized);
    if (normalized !== joined) onCommit(next);
  };

  return (
    <Input
      aria-label={ariaLabel}
      className="font-mono text-[12px]"
      placeholder={placeholder}
      value={text}
      onChange={(e) => handleChange(e.target.value)}
      onBlur={(e) => handleBlur(e.target.value)}
    />
  );
}

const VOICE_GROUPS: readonly { label: string; voices: readonly string[] }[] = [
  { label: "OpenAI", voices: LIVE_PROVIDER_DEFAULTS.openai?.voices ?? [] },
  { label: "Google Gemini", voices: LIVE_PROVIDER_DEFAULTS.google?.voices ?? [] },
  { label: "xAI Grok", voices: LIVE_PROVIDER_DEFAULTS.xai?.voices ?? [] },
];
const ALL_VOICE_PRESETS = new Set(VOICE_GROUPS.flatMap((g) => g.voices));
const CUSTOM_VOICE = "__custom__";

/** Optional live audio voice preset and speaking-style guidance for a bot. */
export function VoiceSection({
  draft,
  update,
  errors,
  showVendorGroups = false,
}: SectionProps & { showVendorGroups?: boolean }) {
  const name = draft.voice.name;
  const isPreset = name === "" || ALL_VOICE_PRESETS.has(name);
  const [customMode, setCustomMode] = useState(!isPreset);
  const lastLocalName = useRef(name);

  useEffect(() => {
    if (name !== lastLocalName.current) {
      lastLocalName.current = name;
      setCustomMode(!isPreset);
    }
  }, [name, isPreset]);

  const selectValue = customMode || !isPreset ? CUSTOM_VOICE : name;

  const setVoice = (patch: Partial<typeof draft.voice>) => {
    if (patch.name !== undefined) lastLocalName.current = patch.name;
    update((d) => ({ ...d, voice: { ...d.voice, ...patch } }));
  };

  return (
    <FormCard title="Voice">
      <p className="m-0 text-[12px] text-subtle">
        Optional preferences for live audio-to-audio calls with this bot. Leave empty to use the workspace default.
      </p>
      <Field
        label="Voice preset"
        hint="Choose a built-in voice or enter a custom preset name."
        error={selectValue === CUSTOM_VOICE ? undefined : errors["voice.name"]}
      >
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            value={selectValue}
            onChange={(e) => {
              const v = e.target.value;
              if (v === CUSTOM_VOICE) {
                setCustomMode(true);
              } else {
                setCustomMode(false);
                setVoice({ name: v });
              }
            }}
          >
            <option value="">Workspace default</option>
            {showVendorGroups ? (
              VOICE_GROUPS.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.voices.map((voice) => (
                    <option key={voice} value={voice}>
                      {voice}
                    </option>
                  ))}
                </optgroup>
              ))
            ) : (
              VOICE_GROUPS.flatMap((group) => group.voices).map((voice) => (
                <option key={voice} value={voice}>
                  {voice}
                </option>
              ))
            )}
            <option value={CUSTOM_VOICE}>Custom voice…</option>
          </Select>
        )}
      </Field>
      {selectValue === CUSTOM_VOICE && (
        <Field label="Custom voice name" hint="Up to 60 characters." error={errors["voice.name"]}>
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              maxLength={60}
              placeholder="e.g. cedar"
              value={name}
              onChange={(e) => setVoice({ name: e.target.value })}
            />
          )}
        </Field>
      )}
      <Field
        label="Speaking style"
        hint={`Optional speaking-style guidance for live voice calls (${draft.voice.instructions.length.toLocaleString("en")} / 1,000).`}
        error={errors["voice.instructions"]}
      >
        {({ id, describedBy, invalid }) => (
          <Textarea
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            rows={3}
            maxLength={1000}
            placeholder="e.g. Speak warmly and concisely. Keep spoken answers brief unless asked for detail."
            value={draft.voice.instructions}
            onChange={(e) => setVoice({ instructions: e.target.value })}
          />
        )}
      </Field>
    </FormCard>
  );
}
