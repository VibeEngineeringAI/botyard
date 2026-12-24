/**
 * Two server processes on one store, run through random interleavings of direct and group messages,
 * bot turns, approvals, injected store failures, crashes and restarts. Whatever happens:
 *   - message ids in a conversation are unique and only grow (a message stored after a quiet point sorts after everything before it);
 *   - each inbox's unread count equals a recount from the messages;
 *   - no turn runs twice for one message;
 *   - once counts are flushed and the periodic check has run, usage totals equal the stored model calls exactly;
 *   - a bot's daily budget is never passed by more than the calls already under way when it ran out.
 */
import { expect, it } from "vitest";
import {
  ComputerSpec,
  idTime,
  keys,
  MemoryDocumentStore,
  MemoryObjectStore,
  ModelPolicy,
  ModelProfile,
  type DocumentStore,
  type Message,
  type ModelRef,
} from "@botyard/core";
import { catalog } from "../models/catalog.ts";
import { directory } from "../models/directory.ts";
import { routingLog } from "../models/routing-log.ts";
import { usageStore, type UsageStore } from "../models/usage.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { flushInbox } from "./inbox.ts";
import type { LanguageModelV4 } from "./router.ts";
import { changeConversation, spentToday } from "./store.ts";
import { fakeCoordinator, lastRole, lastUserText, scripted, startHarness, T0, type Harness } from "./test-helpers.ts";

const SIM = "BOTYARD_CHAT_PROCESSES";
const params = simulationParams(SIM, { runs: 3, steps: 14 });

/** Each call to the priced model costs exactly this (5 input and 5 output tokens at $1000 per million). */
const CALL_USD = 0.01;
const BUDGET_USD = 0.05;
const DAY_MS = 86_400_000;

type Fault = "usage#" | "inbox#" | "conv#" | "routing#";

/** One process's view of the shared store: it can be made to fail one write, or to stop answering altogether (a crash). */
function processStore(inner: DocumentStore) {
  const state = { dead: false, fail: undefined as Fault | undefined };
  const alive = () => {
    if (state.dead) throw new Error("The process stopped.");
  };
  const failing = (pk: string) => {
    if (state.fail && pk.startsWith(state.fail)) {
      state.fail = undefined;
      throw new Error(`Injected failure writing ${pk}.`);
    }
  };
  const store: DocumentStore = {
    get: async (pk, sk) => (alive(), inner.get(pk, sk)),
    query: async (pk, options) => (alive(), inner.query(pk, options)),
    put: async (pk, sk, data, options) => (alive(), failing(pk), inner.put(pk, sk, data, options)),
    delete: async (pk, sk, options) => (alive(), inner.delete(pk, sk, options)),
    transact: async (pk, ops) => (alive(), failing(pk), inner.transact(pk, ops)),
    ping: () => inner.ping(),
    // The store is shared: a process going away never closes it for the others.
    close: async () => undefined,
  } as DocumentStore;
  return { store, state };
}

interface Process {
  h: Harness;
  state: { dead: boolean; fail: Fault | undefined };
  usage: UsageStore;
  clock: { time: number };
}

let clientIds = 0;
/** What the runs did, so a run that exercises nothing is noticed. */
const statuses = new Map<number, number>();
const coverage = { decisions: 0, spent: 0, approvals: 0 };

it("two processes keep ids ordered, inbox counts exact, one turn per message, usage exact and the budget within its window", async () => {
  await forEachSeed(SIM, params, async (seed, random) => {
    const baseClock = { time: T0 };
    const inner = new MemoryDocumentStore({ now: () => baseClock.time });
    const objects = new MemoryObjectStore({ now: () => baseClock.time });
    const model = scripted((prompt) =>
      lastRole(prompt) === "user" && /\bexec\b/.test(lastUserText(prompt)) ? { tool: "computer_exec", input: { command: "pwd" } } : { text: "ok" });
    const flushMs = pickOne(random, [0, 5, 20]);

    async function start(skew: number): Promise<Process> {
      const { store, state } = processStore(inner);
      const clock = { time: baseClock.time + skew };
      const h = await startHarness(
        { resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "m" ? model : undefined) as LanguageModelV4 | undefined },
        { BOTYARD_USAGE_FLUSH_MS: String(flushMs) },
        { ctx: { docs: store, objects }, clock } as unknown as Harness,
      );
      h.ctx.services.coordinator = fakeCoordinator();
      const usage = usageStore(h.ctx, 30);
      h.ctx.services.models = directory(h.ctx, catalog(h.ctx), routingLog(h.ctx, usage).record);
      return { h, state, usage, clock };
    }

    const processes: Process[] = [await start(0), await start(pickInt(random, 41) - 20)];
    const retired: Process[] = [];
    const first = processes[0]!.h;
    await first.addProvider({ id: "prv_demo", kind: "mock", name: "Demo" });
    await first.addProvider({ id: "self", kind: "openai-compatible" });
    const profile = ModelProfile.parse({ id: "p", label: "Priced", provider: "self", model: "m", tier: "medium", price: { inputPerMTok: 1000, outputPerMTok: 1000 }, createdAt: 1, updatedAt: 1 });
    await first.ctx.docs.put(keys.workspace, keys.modelProfile("p"), profile);
    await first.ctx.docs.put(keys.workspace, keys.modelPolicy("pol"), ModelPolicy.parse({
      id: "pol", name: "P", complexity: { judge: "off" }, compaction: { enabled: false }, tasks: { chat: { standard: ["p"] } }, createdAt: 1, updatedAt: 1,
    }));
    const echo = await first.addBot("Echo", { routing: { primary: profile, fallbacks: [], maxDailyUsd: BUDGET_USD }, modelPolicyId: "pol" });
    const gate = await first.addBot("Gate", {
      routing: { primary: { provider: "self", model: "m" }, fallbacks: [] },
      computer: ComputerSpec.parse({ enabled: true }),
      requireApprovalFor: ["computer_exec"],
    });
    const atlas = await first.addBot("Atlas");
    const juno = await first.addBot("Juno");
    const direct = (await first.call("POST", "conversations", { kind: "direct", botIds: [echo.id], title: "Echo" }, 201)).id as string;
    const gated = (await first.call("POST", "conversations", { kind: "direct", botIds: [gate.id], title: "Gate" }, 201)).id as string;
    const group = (await first.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id], title: "Group" }, 201)).id as string;
    const conversations = [direct, gated, group];
    const log: string[] = [];

    const request = (p: Process, method: string, path: string, body?: unknown) =>
      p.h.app.request(`/api/${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const send = async (p: Process, id: string, text: string) => {
      const response = await request(p, "POST", "chat", { id, message: { id: `sim-${++clientIds}`, role: "user", parts: [{ type: "text", text }] } });
      await response.text();
      statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
      return response.status;
    };
    const transcript = async (id: string): Promise<Message[]> => (await inner.query<Message>(keys.messages(id), { prefix: "msg#", limit: 1000 })).items.map((doc) => doc.data);
    const live = () => processes.filter((p) => !p.state.dead);
    const quiesce = async () => {
      for (const p of processes) await p.h.idle();
    };

    const seen = new Map<string, Set<string>>();
    const checkOrder = async () => {
      for (const id of conversations) {
        const ids = (await transcript(id)).map((m) => m.id);
        const before = seen.get(id) ?? new Set<string>();
        const newest = [...before].sort().at(-1);
        // Everything stored since the last quiet point sorts after what was there then.
        const added = ids.filter((m) => !before.has(m));
        expect(added.filter((m) => newest !== undefined && m <= newest), `${id}\n${log.join("\n")}`).toEqual([]);
        seen.set(id, new Set(ids));
      }
    };

    try {
      for (let step = 0; step < params.steps; step++) {
        const ops = 1 + pickInt(random, 2);
        const running: Promise<unknown>[] = [];
        for (let o = 0; o < ops; o++) {
          const p = pickOne(random, live());
          const kind = pickOne(random, ["direct", "direct", "group", "gate", "approve", "fault", "crash", "restart"] as const);
          log.push(`step ${step}: ${kind} on process ${processes.indexOf(p)}`);
          if (process.env[`${SIM}_TRACE`]) console.log(log.at(-1));
          if (kind === "direct") running.push(send(p, direct, `hello ${step}`));
          else if (kind === "group") running.push(send(p, group, pickOne(random, ["@Atlas hi", "@Juno hi", "hi all"])));
          else if (kind === "gate") running.push(send(p, gated, "please exec pwd"));
          else if (kind === "approve") {
            running.push((async () => {
              const pending = (await transcript(gated)).flatMap((m) => m.parts).find((part) => part.state === "approval-requested");
              if (!pending) return;
              const response = await request(p, "POST", `conversations/${gated}/approvals`, { toolCallId: pending.toolCallId, approved: random() < 0.7 });
              await response.text();
              if (response.status === 200) coverage.approvals++;
            })());
          } else if (kind === "fault") p.state.fail = pickOne(random, ["usage#", "inbox#", "conv#", "routing#"] as const);
          else if (kind === "crash" || kind === "restart") {
            if (live().length < 2) continue;
            running.push((async () => {
              await new Promise((resolve) => setTimeout(resolve, pickInt(random, 5)));
              if (kind === "crash") p.state.dead = true;
              await p.h.idle();
              await p.h.close().catch(() => undefined);
              processes.splice(processes.indexOf(p), 1);
              retired.push(p);
              processes.push(await start(pickInt(random, 41) - 20));
            })());
          }
        }
        await Promise.allSettled(running);
        if (process.env[`${SIM}_TRACE`]) console.log("ops done");
        await quiesce();
        if (process.env[`${SIM}_TRACE`]) console.log("quiet");
        // Locks a crashed process held run out; everything else is quiet now, so moving the clocks is safe.
        const advance = 100_000;
        baseClock.time += advance;
        for (const p of processes) p.clock.time += advance;
        await checkOrder();
        expect(baseClock.time - T0).toBeLessThan(DAY_MS / 4);
      }

      // --- Recovery: what a restarted process and the periodic jobs do -------------------
      const survivor = live()[0]!;
      survivor.state.fail = undefined;
      for (const id of conversations) {
        // A change claims messages whose inbox count a failure or crash left pending; then delivery catches up.
        while ((await inner.query(keys.messages(id), { prefix: keys.inboxPendingPrefix, limit: 1 })).items.length) {
          await changeConversation(survivor.h.ctx, id, () => null);
          await flushInbox(survivor.h.ctx, id);
        }
        await flushInbox(survivor.h.ctx, id);
      }
      for (const p of live()) await p.usage.flushAll();
      const day = Math.floor(baseClock.time / DAY_MS);
      await survivor.usage.check(Math.floor(T0 / DAY_MS), day);
      await quiesce();

      // --- Invariants -------------------------------------------------------------------------
      const reader = SERVICE_VIEWER.userId;
      for (const id of conversations) {
        const messages = await transcript(id);
        // Inbox: every stored message counts once for each reader who did not write it.
        const counted = messages.filter((m) => !(m.role === "user" && m.userId === reader)).length;
        const entry = await inner.get<{ unread: number }>(keys.inbox(reader), keys.inboxEntry(id));
        expect(entry?.data.unread ?? 0, `${id}\n${log.join("\n")}`).toBe(Math.min(99, counted));
        // One turn per message: a bot never answers twice in a row with nothing from a person between.
        for (let i = 1; i < messages.length; i++) {
          const [a, b] = [messages[i - 1]!, messages[i]!];
          const twice = a.role === "assistant" && b.role === "assistant" && a.author.type === "bot" && b.author.type === "bot" && a.author.botId === b.author.botId;
          expect(twice, `${id}: ${a.id} then ${b.id}\n${log.join("\n")}`).toBe(false);
        }
      }
      // Usage: exactly the stored calls.
      const decisions = (await Promise.all(Array.from({ length: day - Math.floor(T0 / DAY_MS) + 1 }, (_, i) =>
        inner.query(keys.routingDay(new Date((Math.floor(T0 / DAY_MS) + i) * DAY_MS).toISOString().slice(0, 10)), { prefix: keys.routingDecision(""), limit: 1000 }),
      ))).flatMap((page) => page.items);
      const month = new Date(T0).toISOString().slice(0, 7);
      const totals = await Promise.all([echo, gate, atlas, juno].map((bot) => inner.get<{ total: { requests?: number } }>(keys.usageMonth(month), keys.usageBot(bot.id))));
      const requests = totals.reduce((sum, doc) => sum + (doc?.data.total.requests ?? 0), 0);
      expect(requests, log.join("\n")).toBe(decisions.length);
      expect(decisions.every((doc) => idTime((doc.data as { id: string }).id) >= T0 - 1_000)).toBe(true);
      // Budget: checked before a turn starts, recorded when it ends. Two processes can each start one priced call
      // while the bot is just under its limit, so it ends at most two calls over.
      const spent = await spentToday(survivor.h.ctx, echo.id);
      expect(spent, log.join("\n")).toBeLessThanOrEqual(BUDGET_USD + 2 * CALL_USD + 1e-9);
      coverage.decisions += decisions.length;
      coverage.spent = Math.max(coverage.spent, spent);
    } finally {
      for (const p of processes) await p.h.close().catch(() => undefined);
    }
    void seed;
  });
  // The runs answered messages, refused some over budget, counted calls and approved tool calls.
  expect(statuses.get(200)).toBeGreaterThan(0);
  expect(coverage.decisions).toBeGreaterThan(0);
  expect(coverage.spent).toBeGreaterThan(0);
  if (params.runs * params.steps >= 40) expect(coverage.approvals + (statuses.get(429) ?? 0)).toBeGreaterThan(0);
  if (process.env[`${SIM}_REPORT`]) console.log({ statuses: Object.fromEntries(statuses), coverage });
}, 30_000 + params.runs * params.steps * 1_000);
