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
 * call `count` and none can count a call twice. The marker expires with the
 * decision, the only thing that could offer the call again.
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
  type Condition,
  type ModelProfile,
  type Provider,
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
type Tally = Partial<Record<(typeof FIELDS)[number], number>>;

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
interface State {
  since: number;
  checkedThrough: number;
}

const dayOf = (ms: number) => Math.floor(ms / DAY);
const dateOf = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
const whole = (value: number | undefined) => (value !== undefined && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
const bad = (message: string) => new HttpError(400, "invalid_request", message);

function plus(a: Tally, b: Tally): Tally {
  const sum: Tally = {};
  for (const field of FIELDS) {
    const value = (a[field] ?? 0) + (b[field] ?? 0);
    if (value) sum[field] = value;
  }
  return sum;
}

function counters(tally: Tally): UsageCounters {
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

export function usageStore(ctx: AppContext, retentionDays: number) {
  let stopped = false;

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

  const providerKind = remembered(ctx, async (providerId) => (await ctx.docs.get<Provider>(keys.workspace, keys.provider(providerId)))?.data.kind);
  // Read each time, not remembered: a profile can be given another model or price at any moment,
  // and a call is counted once, at whatever this returns.
  const profileOf = async (profileId: string) => (await ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(profileId)))?.data;

  /**
   * The decision with a cost, where it has none and one can be worked out.
   * New calls are priced when they are made. This is for the decisions stored
   * before models without a price of their own were charged at the provider's
   * published price: they are counted at today's price for the model (its
   * profile's, else the published one) instead of as "no price". A profile
   * that has since been pointed at another model does not price them.
   */
  async function priced(decision: RoutingDecision): Promise<RoutingDecision> {
    const input = decision.inputTokens ?? 0;
    const output = decision.outputTokens ?? 0;
    if (decision.costUsd !== undefined || input + output <= 0) return decision;
    const { profileId, provider } = decision.chosen;
    const profile = profileId ? await profileOf(profileId) : undefined;
    // The provider is only read when the profile does not settle the price.
    const price = callPrice(decision.chosen, profile, undefined) ?? callPrice(decision.chosen, undefined, await providerKind(provider));
    if (!price) return decision;
    const costUsd = tokenCharge(price, { input, cacheRead: decision.cacheReadTokens ?? 0, cacheWrite: decision.cacheWriteTokens ?? 0, output });
    return { ...decision, costUsd, costEstimated: true };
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
    day: string;
    delta: Tally;
    owner: Pick<CellDoc, "userId" | "botId">;
    cells: { sk: string; key: CellKey; expiresAt?: number }[];
    subjects: string[];
    resolve: (added: boolean) => void;
    reject: (error: unknown) => void;
  };
  const queues = new Map<string, Contribution[]>();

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
          puts.set(item.marker, { type: "put", sk: item.marker, data: { at: item.at }, condition: "absent", expiresAt: item.at + retentionDays * DAY });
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
   */
  async function count(stored: RoutingDecision): Promise<boolean> {
    const decision = await priced(stored);
    const at = idTime(decision.id);
    const iso = new Date(at).toISOString();
    const day = iso.slice(8, 10);
    const pk = keys.usageMonth(iso.slice(0, 7));
    const userId = decision.userId ?? decision.ownerId;
    const owner = { ...(userId ? { userId } : {}), botId: decision.botId };
    const key: CellKey = { task: decision.task, provider: decision.chosen.provider, model: decision.chosen.model };
    // Decisions written before the flag existed carry a cost without saying where it came from:
    // OpenRouter reports what a call cost, every other kind of provider is charged from a price list.
    const estimated = decision.costUsd !== undefined && (decision.costEstimated ?? (await providerKind(decision.chosen.provider)) !== "openrouter");
    const delta = tallyOf(decision, estimated);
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
        // Coalesce this turn's arrivals and those received during each commit.
        setImmediate(() => { void flush(pk, queue); });
      }
      pending.push({ marker, at: decision.at, day, delta, owner, cells: cellTargets, subjects: subjectTargets, resolve, reject });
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
          if (await count(await attributed(doc.data))) added++;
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

  return { attributed, priced, count, check, checkRecent, start, report, subject };
}
