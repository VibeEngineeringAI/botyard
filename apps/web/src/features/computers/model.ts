/** Pure helpers for the fleet view (tested in model.test.ts). */
import type { Computer, ComputerEventType, ComputerState } from "@botyard/core";
import { countdown } from "../../lib/format.ts";
import type { Tone } from "../../ui/index.ts";

/** States that hold a slot on the host. */
export const RUNNING: ReadonlySet<ComputerState> = new Set(["booting", "ready", "busy", "idle", "stopping"]);

export function isRunning(c: Pick<Computer, "state">): boolean {
  return RUNNING.has(c.state);
}

/** States in which Stop / Snapshot / Run a command make sense. */
export function canOperate(c: Pick<Computer, "state">): boolean {
  return c.state === "ready" || c.state === "busy" || c.state === "idle";
}

export interface ConversationRef {
  title: string;
  kind: string;
}

export interface HolderView {
  /** "Chat", "Routine run", "Command" … */
  kind: string;
  /** What is shown after the kind: a conversation title or an id. */
  detail?: string;
  conversationId?: string;
}

/**
 * Lease holders are strings like `chat:<conversationId>`, `routine:<runId>` or
 * `api:exec`. `conversations` maps conversation ids to what is known about them.
 * Members get every holder as the plain marker `in-use` (holders embed other
 * people's conversation ids; see `forMemberComputer`).
 */
export const IN_USE_HOLDER = "in-use";

/** `label` is the lease's `holderLabel`, which the server sets so views need no lookup. */
export function holderView(holder: string, conversations: ReadonlyMap<string, ConversationRef> = new Map(), label?: string): HolderView {
  if (holder === IN_USE_HOLDER) return { kind: "In use" };
  const i = holder.indexOf(":");
  const prefix = i < 0 ? holder : holder.slice(0, i);
  const rest = i < 0 ? "" : holder.slice(i + 1);
  switch (prefix) {
    case "chat": {
      const c = conversations.get(rest);
      // Routine and webhook runs talk to the bot through a "run" conversation.
      return { kind: c?.kind === "run" ? "Run" : "Chat", detail: c?.title || label || rest, conversationId: rest };
    }
    case "routine":
      return { kind: "Routine run", detail: label || rest };
    case "webhook":
      return { kind: "Webhook delivery", detail: label || rest };
    case "api":
      return rest === "exec" ? { kind: "Command from this page or the API" } : { kind: "API", detail: rest };
    default:
      return { kind: holder };
  }
}

/** 4m 12s, 2h 05m, 38s. Coarser than a clock, for "idle for" and "expires in". */
export function humanSpan(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "9:41" (or "1:52:39" past an hour, the same format as the chat panel) until shutdown, or "due" once the time has passed (the coordinator acts on its next sweep). */
export function shutdownCountdown(shutdownAt: number | undefined, now: number): { text: string; soon: boolean } | null {
  if (shutdownAt === undefined) return null;
  const left = shutdownAt - now;
  if (left <= 0) return { text: "due now", soon: true };
  return { text: countdown(left), soon: left < 60_000 };
}

export const eventTone: Record<ComputerEventType, Tone> = {
  booting: "accent",
  booted: "ready",
  restored: "ready",
  leased: "busy",
  released: "idle",
  "lease-expired": "busy",
  idle: "idle",
  snapshot: "ready",
  stopping: "idle",
  stopped: "idle",
  evicted: "busy",
  "backed-up": "ready",
  updating: "accent",
  updated: "ready",
  failed: "danger",
};

export const eventLabel: Record<ComputerEventType, string> = {
  booting: "booting",
  booted: "booted",
  restored: "restored",
  leased: "in use",
  released: "free",
  "lease-expired": "hold timed out",
  idle: "idle",
  snapshot: "snapshot saved",
  stopping: "stopping",
  stopped: "stopped",
  evicted: "stopped to make room",
  "backed-up": "backed up",
  updating: "updating",
  updated: "updated",
  failed: "failed",
};

/** Chat leases whose title must still be fetched: those the server did not label. */
export function unlabelledChatIds(computers: Pick<Computer, "leases">[]): string[] {
  const ids = computers.flatMap((c) => c.leases.filter((l) => !l.holderLabel && l.holder.startsWith("chat:") && l.holder.length > 5).map((l) => l.holder.slice(5)));
  return [...new Set(ids)];
}

/** "14:02:11" today, "25 Nov 14:02:11" on any other day. */
export function eventStamp(at: number, now: number): string {
  const d = new Date(at);
  if (d.toDateString() === new Date(now).toDateString()) return clockSeconds(at);
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${clockSeconds(at)}`;
}

/** "restoring" → "Restoring". Phases are free-form words from the coordinator. */
export function phaseLabel(phase: string): string {
  const words = phase.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "Chromium image d108a144", "Debian, unkernel v0.2.0-…": a short name for `Computer.image`. */
export function imageLabel(image: string): string {
  const i = image.indexOf(":");
  const kind = i < 0 ? image : image.slice(0, i);
  const version = i < 0 ? "" : image.slice(i + 1);
  if (kind === "alpine-chromium") return `Chromium image ${version.slice(0, 8)}`;
  const name = kind.charAt(0).toUpperCase() + kind.slice(1);
  return version ? `${name} ${version}` : name;
}

/** HH:MM:SS in local time. */
export function clockSeconds(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** The note shown wherever a bot's computer is: it is one machine for everyone who uses that bot. */
export const SHARED_COMPUTER_NOTE =
  "A bot's computer is shared by everyone who uses that bot. Files you or the bot put on it are visible to them, and they can run commands on it.";

/** Members only ever see "In use", never who holds a computer, so "In use by" would read "In use by: In use". */
export const inUseLabel = (isAdmin: boolean) => (isAdmin ? "In use by" : "Activity");
