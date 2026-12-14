import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import type { WorkspaceEvent } from "@botyard/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEventToCache } from "./events.ts";
import { memoryQk } from "./memory.ts";
import { createQueryClient, DEFAULT_STALE_MS, EVENT_COVERED_KEYS, EVENT_COVERED_STALE_MS } from "./queryClient.ts";
import { qk } from "./queryKeys.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "./seeded.ts";

const stream = vi.hoisted(() => ({ open: false }));
vi.mock("./events.ts", async (original) => ({ ...(await original<typeof import("./events.ts")>()), eventStreamOpen: () => stream.open }));

const PREFIX = "BOTYARD_WEBLOAD_STALE";
const IDS = ["a", "b", "c_1", "x"];

/** Every key family the app caches, each built from one id: the covered ones and some that events do not announce. */
const families: Record<string, (id: string) => QueryKey> = {
  "bots.list": () => qk.bots.list,
  "bots.detail": (id) => qk.bots.detail(id),
  "conversations.inbox": (id) => qk.conversations.inbox((["personal", "bot-dm", "shared"] as const)[id.length % 3]!),
  "conversations.detail": (id) => qk.conversations.detail(id),
  "conversations.messages": (id) => qk.conversations.messages(id),
  "conversations.checkpoints.latest": (id) => [...qk.conversations.checkpoints(id), "latest"],
  "approvals.list": () => qk.approvals.list,
  "computers.list": () => qk.computers.list,
  "computers.detail": (id) => qk.computers.detail(id),
  "routines.list": () => qk.routines.list,
  "routines.detail": (id) => qk.routines.detail(id),
  "routines.runs": (id) => qk.routines.runs(id),
  "webhooks.list": () => qk.webhooks.list,
  "webhooks.detail": (id) => qk.webhooks.detail(id),
  "webhooks.deliveries": (id) => qk.webhooks.deliveries(id),
  "memory.scope": (id) => memoryQk.scope("bot", id, "", "", true, 3),
};
/** Not announced by any event, or announced only for some changes: these must keep the short default. */
const uncovered: Record<string, (id: string) => QueryKey> = {
  "conversations.people": (id) => qk.conversations.people(id),
  "conversations.holder": (id) => qk.conversations.holder(id),
  "conversations.turn": (id) => qk.conversations.turn(id),
  "bots.capabilities": (id) => qk.bots.capabilities(id),
  "computers.policy": () => qk.computers.policy,
  "computers.backups": (id) => qk.computers.backups(id),
  "providers.models": (id) => qk.providers.models(id),
  voiceStatus: (id) => qk.voiceStatus(id),
  "auth.me": () => qk.auth.me,
  "memory.features": () => memoryQk.features,
};

/** One event of every kind the covered families depend on, about `id`. */
const eventsAbout = (id: string): WorkspaceEvent[] => [
  { type: "bot.changed", botId: id } as WorkspaceEvent,
  { type: "conversation.changed", conversationId: id } as WorkspaceEvent,
  { type: "message.created", conversationId: id, messageId: `m_${id}` },
  { type: "approval.changed", conversationId: id, userIds: [], pending: true },
  { type: "checkpoint.created", conversationId: id, checkpointId: `cp_${id}` },
  { type: "computer.changed", computerId: id, state: "ready" },
  { type: "routine.changed", routineId: id } as WorkspaceEvent,
  { type: "routine.run", routineId: id, runId: `run_${id}`, status: "succeeded" } as WorkspaceEvent,
  { type: "webhook.changed", endpointId: id } as WorkspaceEvent,
  { type: "webhook.delivery", endpointId: id, deliveryId: `d_${id}`, status: "duplicate" },
  { type: "memory.changed", scope: "bot", botId: id, entryId: `e_${id}` },
];

const staleTimeOf = (client: QueryClient, key: QueryKey): number => {
  const query = client.getQueryCache().find({ queryKey: key, exact: true }) as Query;
  const staleTime = (query.options as { staleTime?: unknown }).staleTime;
  return typeof staleTime === "function" ? (staleTime as (q: Query) => number)(query) : (staleTime as number);
};

const covered = (key: QueryKey) => EVENT_COVERED_KEYS.some((prefix) => prefix.every((part, i) => key[i] === part));

beforeEach(() => {
  stream.open = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createQueryClient staleTime", () => {
  it("keeps the short default for whatever no event announces, open stream or not", async () => {
    const params = simulationParams(PREFIX, { runs: 5, steps: 40 });
    await forEachSeed(PREFIX, params, (_seed, random) => {
      const client = createQueryClient();
      stream.open = random() < 0.5;
      for (let step = 0; step < params.steps; step++) {
        const [name, make] = pickOne(random, Object.entries(uncovered));
        const key = make(pickOne(random, IDS));
        expect(covered(key), name).toBe(false);
        client.setQueryData(key, { step });
        expect(staleTimeOf(client, key), name).toBe(DEFAULT_STALE_MS);
      }
    });
  });

  it("gives event-covered answers the long time only while the stream is open and only if fetched since it opened", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const client = createQueryClient();
    const before = qk.bots.list;
    client.setQueryData(before, { items: [] });
    expect(staleTimeOf(client, before)).toBe(DEFAULT_STALE_MS);

    stream.open = true;
    vi.setSystemTime(1_000_500);
    // Fetched before the stream was seen open: a change in between may have been missed.
    expect(staleTimeOf(client, before)).toBe(DEFAULT_STALE_MS);
    vi.setSystemTime(1_001_000);
    const after = qk.conversations.detail("c_1");
    client.setQueryData(after, { id: "c_1" });
    expect(staleTimeOf(client, after)).toBe(EVENT_COVERED_STALE_MS);

    stream.open = false;
    expect(staleTimeOf(client, after)).toBe(DEFAULT_STALE_MS);
    stream.open = true;
    vi.setSystemTime(1_002_000);
    // Seen open again: only answers from then on count as covered.
    expect(staleTimeOf(client, after)).toBe(DEFAULT_STALE_MS);
  });

  it("covers only keys some live event invalidates (seeded: random families, ids and events)", async () => {
    vi.useFakeTimers();
    const params = simulationParams(PREFIX, { runs: 3, steps: 12 });
    await forEachSeed(PREFIX, params, async (_seed, random) => {
      for (let step = 0; step < params.steps; step++) {
        const [name, make] = pickOne(random, Object.entries(families));
        const id = pickOne(random, IDS);
        const key = make(id);
        expect(covered(key), name).toBe(true);
        // Some event about this id marks the (unwatched) query stale; events about another id may or may not.
        const events = eventsAbout(id);
        const order = events.map((_, i) => i).sort(() => pickInt(random, 3) - 1);
        let invalidated = false;
        for (const index of order) {
          const client = createQueryClient();
          client.setQueryData(key, { pages: [{ items: [] }], pageParams: [undefined], items: [] });
          applyEventToCache(client, events[index]!);
          await vi.advanceTimersByTimeAsync(150);
          if (client.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated) {
            invalidated = true;
            break;
          }
        }
        expect(invalidated, `${name} ${JSON.stringify(key)}`).toBe(true);
      }
    });
  });
});
