/**
 * Usage totals: what the workspace's model calls added up to, kept as the
 * calls are recorded so the figures outlive the per-call records (which expire)
 * and a long range is a few reads on any backend.
 *
 * Every counted call is added, in ONE transaction on the month's partition, to
 *   h#<DD>#<user>#<bot>   that person's calls to that bot that day, per hour, task and model (kept a week)
 *   d#<DD>#<user>#<bot>   the same per task and model for the day
 *   m#<user>#<bot>        the same for the month
 *   u#<user>, b#<bot>     the person's and the bot's totals for the month, with each day's share
 * together with a marker `seen#<DD>#<decisionId>` that must not exist yet. The
 * marker makes counting a decision idempotent: the live path, the first fill
 * from decisions stored before this existed, and the periodic check that finds
 * decisions stored but not counted (a process died between the two writes) all
 * call `count` and none can count a call twice. The marker expires when the
 * stored decision does, the only thing that could offer the call again, so a
 * later change to the retention setting cannot let a call be counted twice.
 *
 * The marker also keeps what that transaction booked (`booked`): the call's
 * exact share of the totals. Counting never prices a call: one stored without
 * a cost is booked as unpriced (its cost unknown), whatever the model costs
 * today. Markers written before this hold only `at`; an older version priced
 * such calls when it counted them, so what they booked is not recoverable.
 *
 * Three grains because the page reads three kinds of range: a day by hour, a
 * month or quarter by day, a year by month. Each reads documents of its own
 * grain, so a year is twelve small queries rather than every day of it.
 */
import {
  assertTransact,
  MAX_TRANSACT_OPS,
  callPrice,
  ConditionFailedError,
  idTime,
  keys,
  TaskKind,
  tokenCharge,
  USAGE_BUCKETS,
  USAGE_DIMENSIONS,
  type Conversation,
  type ListPrice,
  type Condition,
  type ModelProfile,
  type RoutingDecision,
  type TransactOp,
  type UsageBucket,
  type UsageCounters,
  type UsageDimension,
  type UsageReport,
  type UsageRow,
  type UsageSubjectMonth,
} from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { providersFor } from "../bots/provider-store.ts";

const DAY = 86_400_000;
/** Hourly figures are kept for the last week; older days keep their day and month figures. */
export const HOURLY_DAYS = 7;
/** Money is stored in billionths of a dollar: integers, so totals are exact whatever order calls arrive in. */
const NANO = 1e9;
const CHECK_EVERY_MS = 60 * 60_000;
const CHECK_LEASE_MS = 30 * 60_000;
/** A check starts this far before the last one ended: a call is stored when it ends, under the time it began. */
const CHECK_OVERLAP_MS = 60 * 60_000;
const CACHE_MS = 60_000;
const COUNT_ATTEMPTS = 12;

const FIELDS = ["requests", "failed", "inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "costNano", "estimatedNano", "unpricedRequests", "unpricedTokens"] as const;
/** Counters as stored: whole numbers, zero fields left out. */
export type Tally = Partial<Record<(typeof FIELDS)[number], number>>;

interface CellKey {
  /** UTC hour 0..23; only in the hourly documents. */
  hour?: number;
  task: TaskKind;
  provider: string;
  model: string;
}
type Cell = CellKey & Tally;
/** h#, d# and m# documents. */
interface CellDoc {
  userId?: string;
  botId: string;
  cells: Cell[];
}
/** u# and b# documents. */
interface SubjectDoc {
  total: Tally;
  days: Record<string, Tally>;
}
/** The `seen#` marker. `booked` is absent on markers written before it was kept. */
interface Marker {
  at: number;
  booked?: Tally;
}
/** What the totals hold for a call: its booked share, "unrecorded" when it was counted before shares were kept. Absent: not counted yet. */
export type Booked = Tally | "unrecorded";
interface State {
  since: number;
  checkedThrough: number;
}

const dayOf = (ms: number) => Math.floor(ms / DAY);
const dateOf = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
const whole = (value: number | undefined) => (value !== undefined && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
const bad = (message: string) => new HttpError(400, "invalid_request", message);

export function plus(a: Tally, b: Tally): Tally {
  const sum: Tally = {};
  for (const field of FIELDS) {
    const value = (a[field] ?? 0) + (b[field] ?? 0);
    if (value) sum[field] = value;
  }
  return sum;
}

export function counters(tally: Tally): UsageCounters {
  return {
    requests: tally.requests ?? 0,
    failed: tally.failed ?? 0,
    inputTokens: tally.inputTokens ?? 0,
    cacheReadTokens: tally.cacheReadTokens ?? 0,
    cacheWriteTokens: tally.cacheWriteTokens ?? 0,
    outputTokens: tally.outputTokens ?? 0,
    costUsd: (tally.costNano ?? 0) / NANO,
    estimatedUsd: (tally.estimatedNano ?? 0) / NANO,
    unpricedRequests: tally.unpricedRequests ?? 0,
    unpricedTokens: tally.unpricedTokens ?? 0,
  };
}

/**
 * What one call adds. A call with tokens but no cost is unpriced, not free: it
 * goes into `unpriced*` and adds nothing to the cost. `estimated` says the cost
 * came from a price list rather than from the provider.
 */
export function tallyOf(decision: RoutingDecision, estimated: boolean): Tally {
  const input = whole(decision.inputTokens);
  const output = whole(decision.outputTokens);
  const tally: Tally = { requests: 1, inputTokens: input, cacheReadTokens: whole(decision.cacheReadTokens), cacheWriteTokens: whole(decision.cacheWriteTokens), outputTokens: output };
  if (!decision.attempts.some((attempt) => attempt.ok)) tally.failed = 1;
  if (decision.costUsd !== undefined) {
    tally.costNano = whole(decision.costUsd * NANO);
    if (estimated) tally.estimatedNano = tally.costNano;
  } else if (input + output > 0) {
    tally.unpricedRequests = 1;
    tally.unpricedTokens = input + output;
  }
  return plus(tally, {});
}

const sameCell = (a: CellKey, b: CellKey) => a.hour === b.hour && a.task === b.task && a.provider === b.provider && a.model === b.model;

function withCell(doc: CellDoc | undefined, owner: Pick<CellDoc, "userId" | "botId">, key: CellKey, delta: Tally): CellDoc {
  const cells = doc?.cells ?? [];
  const at = cells.findIndex((cell) => sameCell(cell, key));
  const cell: Cell = { ...key, ...plus(at < 0 ? {} : cells[at]!, delta) };
  return { ...owner, cells: at < 0 ? [...cells, cell] : cells.map((old, index) => (index === at ? cell : old)) };
}

function withDay(doc: SubjectDoc | undefined, day: string, delta: Tally): SubjectDoc {
  return { total: plus(doc?.total ?? {}, delta), days: { ...doc?.days, [day]: plus(doc?.days[day] ?? {}, delta) } };
}

/** A value read through for a minute, so a burst of calls does not repeat the lookup. Failed lookups are not kept. */
function remembered<T>(ctx: AppContext, load: (key: string) => Promise<T>) {
  const entries = new Map<string, { until: number; value: Promise<T> }>();
  return (key: string): Promise<T> => {
    const now = ctx.now();
    const old = entries.get(key);
    if (old && now < old.until) return old.value;
    if (entries.size >= 2048) entries.delete(entries.keys().next().value!);
    const value = load(key);
    entries.set(key, { value, until: now + CACHE_MS });
    void value.catch(() => {
      if (entries.get(key)?.value === value) entries.delete(key);
    });
    return value;
  };
}

interface Entry extends CellKey {
  /** YYYY-MM-DD for hour and day documents, YYYY-MM for month documents. */
  date: string;
  userId: string | null;
  botId: string;
  tally: Tally;
}

export type UsageStore = ReturnType<typeof usageStore>;

/**
 * How long a counted call waits for others to be written with it, in milliseconds. A busy workspace
 * makes one transaction per month partition per window instead of one per call. A call waiting here
 * when the process dies is not lost: its decision was stored first, and the periodic check counts it.
 * The in-memory store, which nothing shares, writes at once.
 */
export function usageFlushMs(ctx: Pick<AppContext, "config">): number {
  const raw = ctx.config.env.BOTYARD_USAGE_FLUSH_MS;
  const value = raw === undefined || raw === "" ? NaN : Number(raw);
  if (Number.isInteger(value) && value >= 0 && value <= 60_000) return value;
  return ctx.config.documents === "memory" ? 0 : 500;
}

export function usageStore(ctx: AppContext, retentionDays: number, options: { flushMs?: number } = {}) {
  let stopped = false;
  const flushMs = options.flushMs ?? usageFlushMs(ctx);

  /** The person a conversation belongs to: its owner, or the owner of the conversation a bot-to-bot chat was started from. */
  const ownerOf = remembered(ctx, async (conversationId) => {
    let id = conversationId;
    for (let hop = 0; hop < 4; hop++) {
      const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id));
      if (!doc) return undefined;
      if (doc.data.ownerId) return doc.data.ownerId;
      if (!doc.data.sourceConversationId) return undefined;
      id = doc.data.sourceConversationId;
    }
    return undefined;
  });

  const providerKind = async (providerId: string) => (await providersFor(ctx)).kindOf(providerId);
  // Read each time, not remembered: a profile can be given another model or price at any moment,
  // and a call is counted once, at whatever this returns.
  const profileOf = async (profileId: string) => (await ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(profileId)))?.data;

  /**
   * The price a call to this model is charged at when the provider reported no
   * cost: its profile's own, else the published one. A profile that has since
   * been pointed at another model does not price it.
   */
  async function priceOf(chosen: RoutingDecision["chosen"]): Promise<ListPrice | undefined> {
    const profile = chosen.profileId ? await profileOf(chosen.profileId) : undefined;
    // The provider is only read when the profile does not settle the price.
    return callPrice(chosen, profile, undefined) ?? callPrice(chosen, undefined, await providerKind(chosen.provider));
  }

  /**
   * The decision with an estimated cost, where the provider reported none and
   * the model has a price. Only for a call being recorded as it ends: the price
   * is the one in force when the call was made, and it is stored with the call,
   * marked as an estimate, so nothing works it out again later. A decision
   * already stored is never passed here: today's price need not be the one its
   * call was made at.
   */
  async function priced(decision: RoutingDecision): Promise<RoutingDecision> {
    const input = decision.inputTokens ?? 0;
    const output = decision.outputTokens ?? 0;
    if (decision.costUsd !== undefined || input + output <= 0) return decision;
    const found = await priceOf(decision.chosen);
    if (!found) return decision;
    const costUsd = tokenCharge(found, { input, cacheRead: decision.cacheReadTokens ?? 0, cacheWrite: decision.cacheWriteTokens ?? 0, output });
    return { ...decision, costUsd, costEstimated: true };
  }

  /**
   * The decision saying whether its cost is an estimate. Decisions written
   * before `costEstimated` existed carry a cost without saying where it came
   * from: OpenRouter reports what a call cost, every other kind of provider is
   * charged from a price list. Never prices a call: a stored call with no cost
   * keeps none, as the totals counted it.
   */
  async function marked(decision: RoutingDecision): Promise<RoutingDecision> {
    if (decision.costUsd === undefined || decision.costEstimated !== undefined) return decision;
    return { ...decision, costEstimated: (await providerKind(decision.chosen.provider)) !== "openrouter" };
  }

  /** The decision with the person it is counted for filled in, when nobody asked for the call directly. */
  async function attributed(decision: RoutingDecision): Promise<RoutingDecision> {
    if (decision.userId || decision.ownerId) return decision;
    const ownerId = await ownerOf(decision.conversationId);
    return ownerId ? { ...decision, ownerId } : decision;
  }

  type Contribution = {
    marker: string;
    at: number;
    /** When the marker expires: with the stored decision. Absent: never, like a decision stored without an expiry. */
    expiresAt?: number;
    day: string;
    delta: Tally;
    owner: Pick<CellDoc, "userId" | "botId">;
    cells: { sk: string; key: CellKey; expiresAt?: number }[];
    subjects: string[];
    resolve: (added: boolean) => void;
    reject: (error: unknown) => void;
  };
  const queues = new Map<string, Contribution[]>();
  /** Queues waiting for their window to end, by partition, with what starts their write now. */
  const waiting = new Map<string, () => void>();
  const writing = new Set<Promise<void>>();
  /** Calls on their way into a queue (`count` reads before it queues). */
  const arriving = new Set<Promise<unknown>>();
  /** Set once shutdown has flushed: a late call is written at once instead of waiting out a window. */
  let closing = false;

  function schedule(pk: string, queue: Contribution[]) {
    let cancel = () => {};
    const start = () => {
      if (waiting.get(pk) !== start) return;
      cancel();
      waiting.delete(pk);
      const done = flush(pk, queue);
      writing.add(done);
      void done.finally(() => writing.delete(done));
    };
    waiting.set(pk, start);
    if (flushMs > 0 && !closing) {
      const timer = setTimeout(start, flushMs);
      cancel = () => clearTimeout(timer);
    } else {
      // Still coalesces the calls that arrive in the same turn of the event loop.
      const immediate = setImmediate(start);
      cancel = () => clearImmediate(immediate);
    }
  }

  /** Writes every waiting count now and waits for writes under way. On shutdown, after turns have drained. */
  async function flushAll(): Promise<void> {
    while (arriving.size || waiting.size || writing.size) {
      await Promise.allSettled([...arriving]);
      for (const start of [...waiting.values()]) start();
      await Promise.allSettled([...writing]);
    }
  }
  ctx.onShutdown(async () => {
    closing = true;
    await flushAll();
  }, "compute");

  async function commit(pk: string, batch: Contribution[]) {
    try {
      for (let attempt = 1; batch.length; attempt++) {
        const cellKeys = new Set(batch.flatMap(item => item.cells.map(cell => cell.sk)));
        const subjectKeys = new Set(batch.flatMap(item => item.subjects));
        const cells = new Map<string, CellDoc>();
        const subjects = new Map<string, SubjectDoc>();
        const conditions = new Map<string, Condition>();
        async function read<T>(sk: string, into: Map<string, T>) {
          const doc = await ctx.docs.get<T>(pk, sk);
          conditions.set(sk, doc ? { version: doc.version } : "absent");
          if (doc) into.set(sk, doc.data);
        }
        await Promise.all([...Array.from(cellKeys, sk => read(sk, cells)), ...Array.from(subjectKeys, sk => read(sk, subjects))]);
        const puts = new Map<string, TransactOp>();
        for (const item of batch) {
          const marker: Marker = { at: item.at, booked: item.delta };
          puts.set(item.marker, { type: "put", sk: item.marker, data: marker, condition: "absent", ...(item.expiresAt !== undefined && { expiresAt: item.expiresAt }) });
          for (const { sk, key, expiresAt } of item.cells) {
            const data = withCell(cells.get(sk), item.owner, key, item.delta);
            cells.set(sk, data);
            puts.set(sk, { type: "put", sk, data, condition: conditions.get(sk)!, ...(expiresAt !== undefined && { expiresAt }) });
          }
          for (const sk of item.subjects) {
            const data = withDay(subjects.get(sk), item.day, item.delta);
            subjects.set(sk, data);
            puts.set(sk, { type: "put", sk, data, condition: conditions.get(sk)! });
          }
        }
        const ops = [...puts.values()];
        try {
          assertTransact(ops);
        } catch (error) {
          // Existing cells can be large. Split before sending any oversized write,
          // isolating a single invalid contribution from its neighbours.
          if (batch.length === 1) throw error;
          const half = Math.floor(batch.length / 2);
          await commit(pk, batch.slice(0, half));
          await commit(pk, batch.slice(half));
          return;
        }
        try {
          await ctx.docs.transact(pk, ops);
          for (const item of batch) item.resolve(true);
          return;
        } catch (error) {
          if (!(error instanceof ConditionFailedError)) throw error;
          const markers = await Promise.all(batch.map(item => ctx.docs.get(pk, item.marker)));
          batch = batch.filter((item, i) => {
            if (!markers[i]) return true;
            item.resolve(false);
            return false;
          });
          if (attempt >= COUNT_ATTEMPTS) throw error;
          if (batch.length) await new Promise(resolve => setTimeout(resolve, Math.min(250, 4 * 2 ** attempt) * Math.random()));
        }
      }
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  }

  async function flush(pk: string, pending: Contribution[]) {
    while (pending.length) {
      const keys = new Set<string>();
      let size = 0;
      for (const item of pending) {
        // A repeated id needs its own result: its marker will already exist
        // if the preceding batch commits.
        if (keys.has(item.marker)) break;
        keys.add(item.marker);
        for (const cell of item.cells) keys.add(cell.sk);
        for (const subject of item.subjects) keys.add(subject);
        if (keys.size > MAX_TRANSACT_OPS) break;
        size++;
      }
      await commit(pk, pending.splice(0, size));
    }
    queues.delete(pk);
  }

  /**
   * Adds a stored decision to the totals. Resolves false when it was already
   * counted. Safe to call for the same decision from any number of processes.
   * `sourceExpiresAt` is when the stored decision expires (null: never); left
   * out, it is assumed to expire after the current retention.
   */
  async function count(stored: RoutingDecision, sourceExpiresAt?: number | null): Promise<boolean> {
    // Never priced here: a stored call without a cost is counted as unpriced, not at today's price.
    const marking = marked(stored);
    arriving.add(marking);
    let decision: RoutingDecision;
    try {
      decision = await marking;
    } finally {
      arriving.delete(marking);
    }
    const at = idTime(decision.id);
    const iso = new Date(at).toISOString();
    const day = iso.slice(8, 10);
    const pk = keys.usageMonth(iso.slice(0, 7));
    const userId = decision.userId ?? decision.ownerId;
    const owner = { ...(userId ? { userId } : {}), botId: decision.botId };
    const key: CellKey = { task: decision.task, provider: decision.chosen.provider, model: decision.chosen.model };
    const delta = tallyOf(decision, decision.costEstimated === true);
    const marker = keys.usageCounted(day, decision.id);
    const hoursExpire = (dayOf(at) + 1 + HOURLY_DAYS) * DAY;

    const cellTargets = [
      { sk: keys.usageDay(day, userId, decision.botId), key },
      { sk: keys.usagePair(userId, decision.botId), key },
      ...(hoursExpire > ctx.now() ? [{ sk: keys.usageHours(day, userId, decision.botId), key: { ...key, hour: Number(iso.slice(11, 13)) }, expiresAt: hoursExpire }] : []),
    ];
    const subjectTargets = [keys.usageBot(decision.botId), ...(userId ? [keys.usageUser(userId)] : [])];

    return new Promise<boolean>((resolve, reject) => {
      let pending = queues.get(pk);
      if (!pending) {
        const queue: Contribution[] = [];
        queues.set(pk, queue);
        pending = queue;
        // Coalesce the arrivals of the window and those received during each commit.
        schedule(pk, queue);
      }
      const expiresAt = sourceExpiresAt === undefined ? decision.at + retentionDays * DAY : sourceExpiresAt ?? undefined;
      pending.push({ marker, at: decision.at, ...(expiresAt !== undefined && { expiresAt }), day, delta, owner, cells: cellTargets, subjects: subjectTargets, resolve, reject });
    });
  }

  /** Counts every stored decision of these UTC days that is not in the totals yet. Returns how many it added. */
  async function check(fromDay: number, toDay: number): Promise<number> {
    let added = 0;
    for (let day = fromDay; day <= toDay && !stopped; day++) {
      const date = dateOf(day);
      const dd = date.slice(8);
      const markers = await queryAll(ctx.docs, keys.usageMonth(date.slice(0, 7)), { prefix: keys.usageCounted(dd, ""), limit: 1000 });
      const seen = new Set(markers.map((doc) => doc.sk));
      let cursor: string | undefined;
      do {
        const page = await ctx.docs.query<RoutingDecision>(keys.routingDay(date), { prefix: keys.routingDecision(""), limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const doc of page.items) {
          if (seen.has(keys.usageCounted(dd, doc.data.id)) || stopped) continue;
          if (await count(await attributed(doc.data), doc.expiresAt ?? null)) added++;
        }
        cursor = page.cursor;
      } while (cursor && !stopped);
    }
    return added;
  }

  /**
   * One pass over the days since the last pass (the first one covers every
   * stored decision). One process at a time holds the lease; a second pass
   * running anyway would only repeat reads.
   */
  async function checkRecent(): Promise<number> {
    const now = ctx.now();
    try {
      await ctx.docs.put(keys.workspace, keys.usageCheckLease, { hostId: ctx.config.hostId }, { condition: "absent", expiresAt: now + CHECK_LEASE_MS });
    } catch (error) {
      if (error instanceof ConditionFailedError) return 0;
      throw error;
    }
    try {
      const state = await ctx.docs.get<State>(keys.workspace, keys.usageState);
      const oldest = dayOf(now - retentionDays * DAY);
      const added = await check(state ? Math.max(oldest, dayOf(state.data.checkedThrough - CHECK_OVERLAP_MS)) : oldest, dayOf(now));
      if (!stopped) await ctx.docs.put<State>(keys.workspace, keys.usageState, { since: state?.data.since ?? oldest * DAY, checkedThrough: now });
      return added;
    } finally {
      await ctx.docs.delete(keys.workspace, keys.usageCheckLease);
    }
  }

  /**
   * Starts the periodic check. Not on the in-memory store: nothing there
   * predates this process or is shared with another one.
   */
  function start(): void {
    if (ctx.config.documents === "memory") return;
    const run = () => {
      checkRecent().then(
        (added) => {
          if (added) ctx.log("models", "Added stored calls that were missing from the usage totals.", { added });
        },
        (error) => ctx.log("models", "Could not check the usage totals against the stored calls.", { error: error instanceof Error ? error.name : "error" }),
      );
    };
    const timer = setInterval(run, CHECK_EVERY_MS);
    timer.unref?.();
    ctx.onShutdown(() => {
      stopped = true;
      clearInterval(timer);
    });
    run();
  }

  /**
   * What the totals booked for these calls, by decision id. Reads each UTC
   * day's markers once, so it suits many calls of a few days.
   */
  async function booked(decisions: readonly RoutingDecision[]): Promise<Map<string, Booked>> {
    const wanted = new Map<string, Set<string>>();
    for (const d of decisions) {
      const date = new Date(idTime(d.id)).toISOString().slice(0, 10);
      const ids = wanted.get(date) ?? new Set<string>();
      ids.add(d.id);
      wanted.set(date, ids);
    }
    const found = new Map<string, Booked>();
    await Promise.all(Array.from(wanted, async ([date, ids]) => {
      const prefix = keys.usageCounted(date.slice(8), "");
      for (const doc of await queryAll<Marker>(ctx.docs, keys.usageMonth(date.slice(0, 7)), { prefix, limit: 1000 })) {
        const id = doc.sk.slice(prefix.length);
        if (ids.has(id)) found.set(id, doc.data.booked ?? "unrecorded");
      }
    }));
    return found;
  }

  async function entries(fromDay: number, toDay: number, bucket: UsageBucket): Promise<Entry[]> {
    const today = dayOf(ctx.now());
    const reads: Promise<Entry[]>[] = [];
    for (let first = fromDay; first <= toDay; ) {
      const start = new Date(first * DAY);
      const month = start.toISOString().slice(0, 7);
      const monthStart = dayOf(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
      const monthEnd = dayOf(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) - 1;
      const last = Math.min(toDay, monthEnd);
      // A month covered from its first day to its last, or to today, is its month documents.
      const wholeMonth = (bucket === "month" || bucket === "all") && first === monthStart && (last === monthEnd || last >= today);
      const prefix = wholeMonth ? "m#" : bucket === "hour" ? "h#" : "d#";
      const dd = (day: number) => String(day - monthStart + 1).padStart(2, "0");
      const range = wholeMonth ? { prefix } : { from: `${prefix}${dd(first)}#`, to: `${prefix}${dd(last + 1)}` };
      reads.push(
        queryAll<CellDoc>(ctx.docs, keys.usageMonth(month), { ...range, limit: 1000 }).then((docs) =>
          docs.flatMap((doc) => {
            const date = wholeMonth ? month : `${month}-${doc.sk.slice(2, 4)}`;
            return doc.data.cells.map(({ hour, task, provider, model, ...tally }): Entry => ({
              date, ...(hour !== undefined ? { hour } : {}), task, provider, model, userId: doc.data.userId ?? null, botId: doc.data.botId, tally,
            }));
          }),
        ),
      );
      first = monthEnd + 1;
    }
    return (await Promise.all(reads)).flat();
  }

  /** GET /api/usage. */
  async function report(query: Record<string, string>): Promise<UsageReport> {
    const today = dayOf(ctx.now());
    const day = (text: string | undefined, fallback: number, what: string) => {
      if (text === undefined) return fallback;
      const ms = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;
      if (Number.isNaN(ms) || dateOf(dayOf(ms)) !== text) throw bad(`${what} must be a day written as YYYY-MM-DD.`);
      return dayOf(ms);
    };
    const toDay = day(query.to, today, "The last day");
    const fromDay = day(query.from, toDay - 29, "The first day");
    if (fromDay > toDay) throw bad("The first day must not be after the last day.");
    const bucket = (query.bucket ?? "day") as UsageBucket;
    if (!USAGE_BUCKETS.includes(bucket)) throw bad("Usage can be split by hour, day or month, or not split (all).");
    const longest = bucket === "hour" ? HOURLY_DAYS + 1 : bucket === "day" ? 366 : 1830;
    if (toDay - fromDay + 1 > longest) throw bad(bucket === "hour" ? `Hourly usage covers at most ${longest} days.` : bucket === "day" ? "Daily usage covers at most 366 days; split a longer range by month." : "Usage covers at most five years at a time.");
    const by = [...new Set(query.by ? query.by.split(",") : [])] as UsageDimension[];
    if (by.some((dimension) => !USAGE_DIMENSIONS.includes(dimension))) throw bad(`Usage can be grouped by ${USAGE_DIMENSIONS.join(", ")}.`);
    if (query.task !== undefined && !TaskKind.safeParse(query.task).success) throw bad("Unknown task.");
    const wantedUser = query.userId === undefined ? undefined : query.userId === "none" ? null : query.userId;

    const groups = new Map<string, { group: Partial<UsageRow>; tally: Tally }>();
    for (const entry of await entries(fromDay, toDay, bucket)) {
      if (wantedUser !== undefined && entry.userId !== wantedUser) continue;
      if (query.botId !== undefined && entry.botId !== query.botId) continue;
      if (query.provider !== undefined && entry.provider !== query.provider) continue;
      if (query.model !== undefined && entry.model !== query.model) continue;
      if (query.task !== undefined && entry.task !== query.task) continue;
      const period = bucket === "all" ? undefined : bucket === "month" ? entry.date.slice(0, 7) : bucket === "hour" ? `${entry.date}T${String(entry.hour ?? 0).padStart(2, "0")}` : entry.date;
      // Every row of one report has the same fields, so their values in order name the group.
      const group: Partial<UsageRow> = {
        ...(period !== undefined ? { period } : {}),
        ...(by.includes("user") ? { userId: entry.userId } : {}),
        ...(by.includes("bot") ? { botId: entry.botId } : {}),
        ...(by.includes("model") || by.includes("provider") ? { provider: entry.provider } : {}),
        ...(by.includes("model") ? { model: entry.model } : {}),
        ...(by.includes("task") ? { task: entry.task } : {}),
      };
      const id = JSON.stringify(Object.values(group));
      const found = groups.get(id);
      if (found) found.tally = plus(found.tally, entry.tally);
      else groups.set(id, { group, tally: entry.tally });
    }
    const rows = [...groups.values()].map(({ group, tally }): UsageRow => ({ ...group, ...counters(tally) }));
    rows.sort((a, b) => (a.period ?? "").localeCompare(b.period ?? "") || b.costUsd - a.costUsd || b.requests - a.requests);
    const state = await ctx.docs.get<State>(keys.workspace, keys.usageState);
    return { from: dateOf(fromDay), to: dateOf(toDay), bucket, by, rows, ...(state ? { since: state.data.since } : {}), hourlyDays: HOURLY_DAYS };
  }

  /**
   * One person's or one bot's month: a single read by key. A spending limit
   * would call this when a turn starts and compare `total` or a day's figures.
   */
  async function subject(kind: string, id: string, month: string | undefined): Promise<UsageSubjectMonth> {
    if (kind !== "user" && kind !== "bot") throw bad("Usage totals are kept per user and per bot.");
    const wanted = month ?? new Date(ctx.now()).toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(wanted)) throw bad("The month must be written as YYYY-MM.");
    const doc = await ctx.docs.get<SubjectDoc>(keys.usageMonth(wanted), kind === "user" ? keys.usageUser(id) : keys.usageBot(id));
    return {
      kind,
      id,
      month: wanted,
      total: counters(doc?.data.total ?? {}),
      days: Object.fromEntries(Object.entries(doc?.data.days ?? {}).map(([day, tally]) => [day, counters(tally)])),
    };
  }

  async function providerThisMonth(providerId: string): Promise<UsageCounters> {
    const month = new Date(ctx.now()).toISOString().slice(0, 7);
    // Ungrouped and not split by time, so there is one row, or none before the first call.
    const { rows } = await report({ from: `${month}-01`, bucket: "all", provider: providerId });
    return rows[0] ?? counters({});
  }

  return { attributed, priced, marked, booked, count, check, checkRecent, start, report, subject, providerThisMonth, flushAll };
}
