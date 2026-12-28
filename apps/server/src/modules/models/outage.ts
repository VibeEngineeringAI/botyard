/**
 * Notices when model providers leave messages unanswered, and tells admins.
 *
 * Every finished model call passes through here as its routing decision. A call that some model answered
 * says nothing about an outage, even when an earlier model failed; a call nobody answered counts against
 * each provider that was tried. A provider's record ends when it answers a call or an admin changes it.
 */
import { keys, type ModelOutage, type Provider, type RoutingDecision } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { update } from "../../lib/http.ts";
import { providersFor } from "../bots/provider-store.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Failures that last until somebody acts. The others often pass by themselves, so they need longer to count. */
const NEEDS_A_PERSON = new Set(["auth", "no_credit", "not_configured"]);
/** A provider nobody has called for this long is no longer known to be failing. */
const FORGET_AFTER_MS = 3 * DAY;
/** While an outage goes on its record is rewritten at most this often. */
const REFRESH_MS = MINUTE;
/** How long an answered call may rely on an earlier read; another server process may have recorded a failure since. */
const PEEK_MS = 10_000;

interface Trouble {
  /** Calls nobody answered. Stops counting once the provider counts as down. */
  failures: number;
  since: number;
  lastAt: number;
  reason: string;
  conversationId: string;
  /** Set once the failures amount to an outage. */
  downAt?: number;
}

interface OutageRecord {
  providers: Record<string, Trouble>;
  /** When admins were last alerted. Kept after the outage ends, so a provider that comes and goes does not alert each time. */
  alertedAt?: number;
}

function isDown(trouble: Trouble): boolean {
  if (NEEDS_A_PERSON.has(trouble.reason)) return trouble.failures >= 2;
  return trouble.failures >= 3 && trouble.lastAt - trouble.since >= 5 * MINUTE;
}

/** The first alert of an outage waits an hour after the one before it; a continuing outage repeats daily. */
function alertDue(record: OutageRecord, now: number): boolean {
  const down = Object.values(record.providers).flatMap((trouble) => trouble.downAt ?? []);
  if (!down.length) return false;
  if (record.alertedAt === undefined) return true;
  return now - record.alertedAt >= (record.alertedAt >= Math.min(...down) ? DAY : HOUR);
}

export function outageTracker(ctx: AppContext) {
  let peeked: { until: number; value: Promise<OutageRecord | undefined> } | undefined;
  ctx.onShutdown(ctx.events.subscribe((event) => {
    if (event.type === "model-outage.changed") peeked = undefined;
  }));

  const read = async () => (await ctx.docs.get<OutageRecord>(keys.workspace, keys.modelOutage))?.data;

  function peek(): Promise<OutageRecord | undefined> {
    if (peeked && ctx.now() < peeked.until) return peeked.value;
    const entry = { until: ctx.now() + PEEK_MS, value: read() };
    peeked = entry;
    entry.value.catch(() => {
      if (peeked === entry) peeked = undefined;
    });
    return entry.value;
  }

  /** What is still true of a record: a provider that was changed or removed since starts again. */
  function current(record: OutageRecord | null | undefined, provider: (id: string) => Provider | undefined): Record<string, Trouble> {
    return Object.fromEntries(Object.entries(record?.providers ?? {}).filter(([id, trouble]) => {
      const configured = provider(id);
      return configured && configured.updatedAt <= trouble.since && ctx.now() - trouble.lastAt < FORGET_AFTER_MS;
    }));
  }

  const downKey = (providers: Record<string, Trouble>) =>
    Object.entries(providers).filter(([, trouble]) => trouble.downAt).map(([id, trouble]) => `${id} ${trouble.reason}`).sort().join("\n");

  async function apply(change: (providers: Record<string, Trouble>) => boolean): Promise<void> {
    const { get } = await providersFor(ctx);
    let alertedAt: number | undefined;
    let changed = false;
    const record = await update<OutageRecord>(ctx.docs, keys.workspace, keys.modelOutage, (stored) => {
      alertedAt = undefined;
      changed = false;
      const next: OutageRecord = { ...stored, providers: current(stored, get) };
      if (!change(next.providers)) return null;
      changed = downKey(next.providers) !== downKey(stored?.providers ?? {});
      if (alertDue(next, ctx.now())) alertedAt = next.alertedAt = ctx.now();
      return next;
    });
    peeked = { until: ctx.now() + PEEK_MS, value: Promise.resolve(record ?? undefined) };
    if (changed) ctx.events.publish({ type: "model-outage.changed" });
    if (alertedAt === undefined) return;
    const { providers } = await status();
    ctx.log("models", "bots cannot answer: model providers are failing", { providers: providers.map(({ providerId, reason }) => ({ providerId, reason })) });
    await ctx.services.notifications?.notifyModelOutage({ kind: "model_outage", at: alertedAt, providers: providers.map(({ name, reason }) => ({ name, reason })) });
  }

  async function follow(decision: RoutingDecision): Promise<void> {
    const answered = new Set(decision.attempts.filter((attempt) => attempt.ok).map((attempt) => attempt.provider));
    if (answered.size) {
      const known = await peek();
      if (![...answered].some((id) => known?.providers[id])) return;
      return apply((providers) => {
        const cleared = [...answered].filter((id) => providers[id]);
        for (const id of cleared) delete providers[id];
        return cleared.length > 0;
      });
    }
    // Stopped by a person or a shutdown: that the models did not answer means nothing.
    if (decision.attempts.some((attempt) => attempt.error === "aborted")) return;
    const reasons = new Map(decision.attempts.map((attempt) => [attempt.provider, attempt.error ?? "error"]));
    await apply((providers) => {
      const now = ctx.now();
      let changed = false;
      for (const [id, reason] of reasons) {
        const known = providers[id];
        // One conversation whose request a provider refuses, however often it is retried, is about that request.
        if (reason === "bad_request" && known?.conversationId === decision.conversationId) continue;
        if (known?.downAt && known.reason === reason && now - known.lastAt < REFRESH_MS) continue;
        const trouble: Trouble = {
          ...known,
          failures: known?.downAt ? known.failures : (known?.failures ?? 0) + 1,
          since: known?.since ?? now,
          lastAt: now,
          reason,
          conversationId: decision.conversationId,
        };
        if (!trouble.downAt && isDown(trouble)) trouble.downAt = now;
        providers[id] = trouble;
        changed = true;
      }
      return changed;
    });
  }

  async function status(): Promise<ModelOutage> {
    const [record, { get }] = await Promise.all([read(), providersFor(ctx)]);
    return {
      providers: Object.entries(current(record, get)).flatMap(([providerId, trouble]) =>
        trouble.downAt ? [{ providerId, name: get(providerId)!.name, reason: trouble.reason, since: trouble.since }] : []),
    };
  }

  return {
    status,
    /** Never throws: it runs beside a person's turn. */
    async observe(decision: RoutingDecision): Promise<void> {
      try {
        await follow(decision);
      } catch (error) {
        ctx.log("models", "could not follow whether the model providers answer", { error: error instanceof Error ? error.name : "Unknown error" });
      }
    },
  };
}
