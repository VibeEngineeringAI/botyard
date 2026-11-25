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
 * ws#default                 computer#<id>               Computer (id = `cmp_<botId>`: one per bot)
 * computer-events            evt#<eventId>               ComputerEvent (ids sort by time)
 * ws#default                 policy#coordinator          CoordinatorPolicy
 * ws#default                 routine#<id>                Routine
 * routine#<routineId>        run#<runId>                 RoutineRun (ids sort by time)
 * routine#<routineId>        dedupe#<dedupeKey>          marker so one occurrence runs once
 * ws#default                 hook#<id>                   WebhookEndpoint
 * hook#<endpointId>          idem#<sha256 of key>        idempotency record -> delivery id (with expiry)
 * hook#<endpointId>          dlv#<deliveryId>            WebhookDelivery (ids sort by time)
 * catalog                    item#<itemId>               MarketplaceItem
 * ws#default                 install#<itemId>            Install
 * queue#<name>               job#<jobId>                 Job
 * queue#<name>               due#<availableAt>#<jobId>   index of jobs waiting to run
 */
import { WORKSPACE_ID } from "./domain.ts";

export const keys = {
  workspace: `ws#${WORKSPACE_ID}`,
  provider: (id: string) => `provider#${id}`,
  bot: (id: string) => `bot#${id}`,
  conversation: (id: string) => `conv#${id}`,
  messages: (conversationId: string) => `conv#${conversationId}`,
  message: (id: string) => `msg#${id}`,
  computer: (id: string) => `computer#${id}`,
  computerEvents: "computer-events",
  computerEvent: (id: string) => `evt#${id}`,
  coordinatorPolicy: "policy#coordinator",
  routine: (id: string) => `routine#${id}`,
  routineRuns: (routineId: string) => `routine#${routineId}`,
  routineRun: (id: string) => `run#${id}`,
  routineDedupe: (dedupeKey: string) => `dedupe#${dedupeKey}`,
  hook: (id: string) => `hook#${id}`,
  hookPartition: (endpointId: string) => `hook#${endpointId}`,
  idempotency: (keyHash: string) => `idem#${keyHash}`,
  delivery: (id: string) => `dlv#${id}`,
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
  let timePart = "";
  let rest = time;
  for (let i = 0; i < 10; i++) {
    timePart = CROCKFORD[rest % 32]! + timePart;
    rest = Math.floor(rest / 32);
  }
  return `${prefix}_${timePart}${lastRandom.map((value) => CROCKFORD[value]).join("")}`;
}
