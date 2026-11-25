/**
 * Where each kind of record lives in the DocumentStore (one logical table).
 * Everything is reached by partition + sort key; there are no secondary
 * indexes, so lookups that need another access path get their own index
 * document written alongside the record.
 *
 * Partition                  Sort key                    Record
 * ws#default                 provider#<id>               Provider
 * ws#default                 bot#<id>                    Bot
 * ws#default                 conv#<id>                   Conversation
 * conv#<conversationId>      msg#<messageId>             Message (ids sort by time)
 * ws#default                 chatidx#direct#<botId>      -> the direct conversation with that bot
 * ws#default                 chatidx#botdm#<a>#<b>       -> the conversation between two bots
 * ws#default                 spend#<botId>#<day>         a bot's model spend for one day
 * conv#<conversationId>      lock#turn, holder#<id>      one-turn-at-a-time lock
 * ws#default                 computer#<id>               Computer (id = `cmp_<botId>`: one per bot)
 * computer-events            evt#<eventId>               ComputerEvent (ids sort by time)
 * workspace-events           evt#<eventId>               WorkspaceEvent fan-out between server processes (expires within minutes)
 * ws#default                 policy#coordinator          CoordinatorPolicy
 * ws#default                 routine#<id>                Routine
 * routine#<routineId>        run#<runId>                 RoutineRun (ids sort by time)
 * routine#<routineId>        dedupe#<dedupeKey>          marker so one occurrence runs once
 * ws#default                 hook#<id>                   WebhookEndpoint
 * hook#<endpointId>          idem#<sha256 of key>        idempotency record -> delivery id (with expiry)
 * hook#<endpointId>          dlv#<deliveryId>            WebhookDelivery (ids sort by time)
 * hook#<endpointId>          pending#<deliveryId>        marker: acknowledged delivery not yet enqueued
 * catalog                    item#<itemId>               MarketplaceItem
 * ws#default                 install#<itemId>            Install
 * queue#<name>               job#<jobId>                 Job
 * queue#<name>               due#<availableAt>#<jobId>   index of jobs waiting to run
 *
 * Object store prefixes
 * computers/<computerId>/disk.img                  computer snapshot
 * webhooks/<endpointId>/<deliveryId>/body          raw webhook body (deleted once processed)
 * routines/<routineId>/<runId>/payload.json        large routine payload
 * skills/<itemId>/<version>/<path>                 installed skill files
 * marketplace/<itemId>/<version>/item.json         snapshot of an installed item
 * chat/<conversationId>/parts/<id>                 message parts too large for a document
 */
import { WORKSPACE_ID } from "./domain.ts";

export const keys = {
  workspace: `ws#${WORKSPACE_ID}`,
  provider: (id: string) => `provider#${id}`,
  bot: (id: string) => `bot#${id}`,
  conversation: (id: string) => `conv#${id}`,
  messages: (conversationId: string) => `conv#${conversationId}`,
  message: (id: string) => `msg#${id}`,
  /** Lookup of the direct conversation with a bot (workspace partition). */
  directIndex: (botId: string) => `chatidx#direct#${botId}`,
  /** Lookup of the conversation between two bots (workspace partition). */
  botDmIndex: (a: string, b: string) => `chatidx#botdm#${[a, b].sort().join("#")}`,
  /** A bot's model spend for one day, `day` as YYYY-MM-DD (workspace partition). */
  spendKey: (botId: string, day: string) => `spend#${botId}#${day}`,
  /** The one-turn-at-a-time lock of a conversation, and its expiring holder record (conversation partition). */
  turnLock: "lock#turn",
  turnHolder: (id: string) => `holder#${id}`,
  /** Object store: message parts too large for a document. */
  messagePartsPrefix: (conversationId: string) => `chat/${conversationId}/parts/`,
  messageParts: (conversationId: string, id: string) => `chat/${conversationId}/parts/${id}`,
  computer: (id: string) => `computer#${id}`,
  computerEvents: "computer-events",
  computerEvent: (id: string) => `evt#${id}`,
  coordinatorPolicy: "policy#coordinator",
  /** Live events published by each server process, tailed by the others. */
  workspaceEvents: "workspace-events",
  workspaceEvent: (id: string) => `evt#${id}`,
  routine: (id: string) => `routine#${id}`,
  routineRuns: (routineId: string) => `routine#${routineId}`,
  routineRun: (id: string) => `run#${id}`,
  routineDedupe: (dedupeKey: string) => `dedupe#${dedupeKey}`,
  hook: (id: string) => `hook#${id}`,
  hookPartition: (endpointId: string) => `hook#${endpointId}`,
  idempotency: (keyHash: string) => `idem#${keyHash}`,
  delivery: (id: string) => `dlv#${id}`,
  /** A delivery that was acknowledged but whose job may not be enqueued yet (endpoint partition). */
  deliveryPending: (deliveryId: string) => `pending#${deliveryId}`,
  catalog: "catalog",
  catalogItem: (id: string) => `item#${id}`,
  install: (itemId: string) => `install#${itemId}`,
  queue: (name: string) => `queue#${name}`,
  job: (id: string) => `job#${id}`,
  jobDue: (availableAt: number, id: string) => `due#${String(availableAt).padStart(15, "0")}#${id}`,
} as const;

/** The computer id for a bot. One computer per bot. */
export function computerIdForBot(botId: string): string {
  return `cmp_${botId}`;
}

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
let lastTime = 0;
let lastRandom: number[] = [];

/** Encodes epoch milliseconds the way `newId` does, so `<prefix>_<timePart(t)>` sorts before every id made at or after `t`. */
export function idTimePart(time: number): string {
  let timePart = "";
  let rest = Math.max(0, Math.floor(time));
  for (let i = 0; i < 10; i++) {
    timePart = CROCKFORD[rest % 32]! + timePart;
    rest = Math.floor(rest / 32);
  }
  return timePart;
}

/** The epoch milliseconds encoded in an id made by `newId`. */
export function idTime(id: string): number {
  const timePart = id.slice(id.lastIndexOf("_") + 1, id.lastIndexOf("_") + 11);
  let time = 0;
  for (const char of timePart) time = time * 32 + CROCKFORD.indexOf(char);
  return time;
}

/**
 * A time-sortable id: `<prefix>_<10 chars of time><16 chars of randomness>`,
 * lowercase. Ids made in the same millisecond by one process still sort in the
 * order they were made. Safe to use inside storage keys.
 */
export function newId(prefix: string, now: number = Date.now()): string {
  let time = Math.max(now, lastTime);
  if (time === lastTime) {
    let i = lastRandom.length - 1;
    while (i >= 0 && lastRandom[i] === 31) lastRandom[i--] = 0;
    if (i >= 0) lastRandom[i]!++;
    else time = ++lastTime;
  }
  if (time !== lastTime || lastRandom.length === 0) {
    lastTime = time;
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    lastRandom = [...bytes].map((byte) => byte & 31);
  }
  return `${prefix}_${idTimePart(time)}${lastRandom.map((value) => CROCKFORD[value]).join("")}`;
}
