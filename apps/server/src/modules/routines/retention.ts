import {
  ConditionFailedError,
  KEY_PATTERN,
  StorageError,
  idTime,
  keys,
  type ObjectListItem,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import type { StoredRun } from "./runs.ts";

/** Run documents, dedupe markers, pending reservations, and reserved payload ownership docs expire after 90 days. */
export const RUN_RETENTION_MS = 90 * 86_400_000;

/**
 * TTL for the per-run upload claim written BEFORE `objects.put()`.
 * Protects an in-flight `submit()` upload; once expired, the reservation transaction's
 * version check fails atomically and the sweep may safely reclaim the tracked object.
 */
export const PAYLOAD_UPLOAD_CLAIM_TTL_MS = 15 * 60_000;

/** Maximum objects inspected per bounded sweep pass. */
export const PAYLOAD_SWEEP_BATCH_LIMIT = 100;

/** Lease duration for an active sweep pass, and poll interval for the background sweeper. */
export const PAYLOAD_SWEEP_LEASE_MS = 60_000;

/** Cooldown after completing a full scan of `routines/` before starting from the front again. */
export const PAYLOAD_SWEEP_INTERVAL_MS = 60 * 60_000;

/** Workspace sort key holding the shared sweep lease and pagination cursor. */
export const PAYLOAD_SWEEP_KEY = "routines#payload-sweep";

/** Object metadata identifying payloads written under per-run document ownership. */
export const PAYLOAD_OWNERSHIP_METADATA_KEY = "payload-ownership";
export const PAYLOAD_OWNERSHIP_METADATA_VALUE = "v1";
export const PAYLOAD_OBJECT_METADATA: Readonly<Record<string, string>> = {
  [PAYLOAD_OWNERSHIP_METADATA_KEY]: PAYLOAD_OWNERSHIP_METADATA_VALUE,
};

export type PayloadOwnerDoc =
  | { state: "uploading"; key: string }
  | { state: "reserved"; key: string; reservationId: string };

/** Maximum tolerated inter-server clock skew before treating a future lease/cooldown as a clock step-back. */
export const PAYLOAD_SWEEP_CLOCK_SKEW_MS = 5 * 60_000;

const PAYLOAD_PREFIX = "routines/";
const PAYLOAD_OWNER_PREFIX = "payload#";
const RUN_ID_PATTERN = /^run_[0-9a-hjkmnp-tv-z]{26}$/;

interface PayloadSweepState {
  /** Epoch ms until which other servers should wait before claiming the next pass. */
  until: number;
  /** Opaque `ObjectStore.list("routines/")` cursor where the next pass resumes. */
  cursor?: string;
}

export interface PayloadSweepOptions {
  /** Maximum objects listed and checked in this pass (1..1000). Default `PAYLOAD_SWEEP_BATCH_LIMIT`. */
  limit?: number;
  /** Cooldown after finishing a full scan. Default `PAYLOAD_SWEEP_INTERVAL_MS`. */
  intervalMs?: number;
  /** Lease duration while this pass is running. Default `PAYLOAD_SWEEP_LEASE_MS`. */
  leaseMs?: number;
  /** Returns true when the caller wants this pass to stop early (e.g. shutdown). */
  stopped?: () => boolean;
}

export interface PayloadSweepResult {
  scanned: number;
  deleted: number;
  kept: number;
  errors: number;
  hasMore: boolean;
  skipped?: boolean;
}

type ReclaimDecision = "delete" | "keep" | "gone";

/** Object key for a routine run's large webhook payload. */
export function payloadKey(routineId: string, runId: string): string {
  return `${PAYLOAD_PREFIX}${routineId}/${runId}/payload.json`;
}

/** Directly addressable sort key inside `routine#<routineId>` tracking ownership of one run's payload. */
export function payloadOwnerKey(runId: string): string {
  return `${PAYLOAD_OWNER_PREFIX}${runId}`;
}

/** Parses `routines/<routineId>/<runId>/payload.json`; returns null for any other key (such as `answer.json`). */
export function parsePayloadKey(key: string): { routineId: string; runId: string } | null {
  const parts = key.split("/");
  if (parts.length !== 4 || parts[0] !== "routines" || parts[3] !== "payload.json") return null;
  const routineId = parts[1]!;
  const runId = parts[2]!;
  if (!routineId || !runId) return null;
  return { routineId, runId };
}

/** Extracts the creation timestamp encoded in a time-sortable `run_<ulid>` id, or undefined for legacy/other ids. */
export function parseRunIdTime(runId: string): number | undefined {
  if (!RUN_ID_PATTERN.test(runId)) return undefined;
  const time = idTime(runId);
  return Number.isFinite(time) ? time : undefined;
}

/** Best-effort removal of a routine payload object once its run is terminal or its reservation was rejected. */
export async function deletePayload(ctx: AppContext, key: string, routineId: string, runId: string): Promise<boolean> {
  try {
    return await ctx.objects.delete(key);
  } catch (error) {
    ctx.log("routines", "Could not remove a routine payload; the retention sweep will retry.", {
      routineId,
      runId,
      error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error),
    });
    return false;
  }
}

function isTerminalRun(run: Partial<Pick<StoredRun, "status">> | null | undefined): boolean {
  return run?.status === "succeeded" || run?.status === "failed";
}

/**
 * Conservative 90-day retention check for untracked legacy objects (written before per-run
 * `payload#<runId>` ownership existed). Protects any legacy unadmitted `pending#` reservation
 * through its full 90-day TTL without scanning `pending#`.
 */
function isPastLegacyRetention(item: ObjectListItem, runId: string, now: number): boolean {
  const runTime = parseRunIdTime(runId);
  const validUpdatedAt = Number.isFinite(item.updatedAt);
  if (runTime !== undefined) {
    // A valid time-sortable runId already past the 90-day run TTL cannot belong to a live
    // legacy pending# reservation, even if ObjectInfo.updatedAt was refreshed by a storage copy.
    if (now - runTime >= RUN_RETENTION_MS) return true;
    // When runTime is consistent with `now` (not latched far ahead by a clock step-back),
    // keep untracked legacy objects for the full 90-day window even if object store clocks lag.
    if (runTime <= now + PAYLOAD_SWEEP_CLOCK_SKEW_MS) return false;
  }
  if (!validUpdatedAt) return false;
  return now - item.updatedAt >= RUN_RETENTION_MS;
}

/**
 * Checks whether an object carries the per-run ownership metadata.
 * Falls back to `head()` on backends (such as S3) whose `list()` omits user metadata.
 */
async function isTrackedPayload(ctx: AppContext, item: ObjectListItem): Promise<boolean | null> {
  const metadata = item.metadata ?? (await ctx.objects.head(item.key))?.metadata;
  if (!metadata) return null;
  return metadata[PAYLOAD_OWNERSHIP_METADATA_KEY] === PAYLOAD_OWNERSHIP_METADATA_VALUE;
}

async function listPayloadPage(ctx: AppContext, limit: number, cursor?: string) {
  if (!cursor) return { page: await ctx.objects.list(PAYLOAD_PREFIX, { limit }), resetCursor: false };
  try {
    return { page: await ctx.objects.list(PAYLOAD_PREFIX, { limit, cursor }), resetCursor: false };
  } catch (error) {
    // Saved cursors can become invalid after a backend switch or cloud continuation-token expiry.
    // Only reset on a positive invalid_cursor error; retain the cursor on transient list errors.
    if (error instanceof StorageError && error.code === "invalid_cursor") {
      return { page: await ctx.objects.list(PAYLOAD_PREFIX, { limit }), resetCursor: true };
    }
    throw error;
  }
}

/**
 * Runs one bounded pass over `routines/` to delete webhook payload objects that belong to
 * terminal runs, expired runs (> 90-day TTL), deleted routines' finished/expired runs, or
 * abandoned tracked uploads whose per-run ownership claim expired or was released.
 *
 * Uses O(1) directly addressable `run#<runId>` and `payload#<runId>` point reads (no `pending#`
 * partition scans). Preserves live non-terminal runs (`queued`, `running`, `awaiting_approval`),
 * active upload/reservation claims, untracked legacy objects within the conservative 90-day TTL,
 * and non-payload objects (e.g. `answer.json`).
 *
 * Persists its lease and listing cursor in `ws#default` (`routines#payload-sweep`) so multi-server
 * deployments share work without duplication and make guaranteed forward progress across restarts.
 */
export async function sweepPayloads(ctx: AppContext, options: PayloadSweepOptions = {}): Promise<PayloadSweepResult> {
  const limit = options.limit ?? PAYLOAD_SWEEP_BATCH_LIMIT;
  const intervalMs = options.intervalMs ?? PAYLOAD_SWEEP_INTERVAL_MS;
  const leaseMs = options.leaseMs ?? PAYLOAD_SWEEP_LEASE_MS;
  const isStopped = () => Boolean(options.stopped?.() || ctx.shutdownSignal.aborted);

  if (isStopped()) {
    return { scanned: 0, deleted: 0, kept: 0, errors: 0, hasMore: false, skipped: true };
  }

  const now = ctx.now();
  const state = await ctx.docs.get<PayloadSweepState>(keys.workspace, PAYLOAD_SWEEP_KEY);
  const savedCursor = typeof state?.data?.cursor === "string" && state.data.cursor.length > 0 ? state.data.cursor : undefined;
  const maxFutureUntil = now + Math.max(intervalMs, leaseMs) + PAYLOAD_SWEEP_CLOCK_SKEW_MS;
  if (state && state.data.until > now && state.data.until <= maxFutureUntil) {
    return {
      scanned: 0,
      deleted: 0,
      kept: 0,
      errors: 0,
      hasMore: Boolean(savedCursor),
      skipped: true,
    };
  }

  let claim;
  try {
    claim = await ctx.docs.put<PayloadSweepState>(
      keys.workspace,
      PAYLOAD_SWEEP_KEY,
      { ...(savedCursor ? { cursor: savedCursor } : {}), until: now + leaseMs },
      { condition: state ? { version: state.version } : "absent" },
    );
  } catch (error) {
    if (error instanceof ConditionFailedError) {
      return {
        scanned: 0,
        deleted: 0,
        kept: 0,
        errors: 0,
        hasMore: Boolean(savedCursor),
        skipped: true,
      };
    }
    throw error;
  }

  const startCursor = savedCursor;
  let scanned = 0;
  let deleted = 0;
  let kept = 0;
  let errors = 0;

  try {
    const { page, resetCursor } = await listPayloadPage(ctx, limit, startCursor);
    const activeCursor = resetCursor ? undefined : startCursor;
    let aborted = false;

    for (const item of page.items) {
      if (isStopped()) {
        aborted = true;
        break;
      }
      scanned++;
      if (ctx.now() >= claim.data.until - leaseMs / 2) {
        claim = await ctx.docs.put<PayloadSweepState>(
          keys.workspace,
          PAYLOAD_SWEEP_KEY,
          { ...(activeCursor ? { cursor: activeCursor } : {}), until: ctx.now() + leaseMs },
          { condition: { version: claim.version } },
        );
      }

      const parsed = parsePayloadKey(item.key);
      if (!parsed) {
        kept++;
        continue;
      }
      const pk = keys.routineRuns(parsed.routineId);
      const sk = keys.routineRun(parsed.runId);
      const ownerSk = payloadOwnerKey(parsed.runId);
      if (!KEY_PATTERN.test(pk) || !KEY_PATTERN.test(sk) || !KEY_PATTERN.test(ownerSk)) {
        kept++;
        continue;
      }

      try {
        const decision = await decidePayloadReclaim(ctx, item, parsed.runId, pk, sk, ownerSk);
        if (decision === "keep") {
          kept++;
          continue;
        }
        if (decision === "gone") continue;
        if (await ctx.objects.delete(item.key)) deleted++;
      } catch (error) {
        errors++;
        ctx.log("routines", "Could not inspect or remove a routine payload during retention sweep.", {
          routineId: parsed.routineId,
          runId: parsed.runId,
          error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error),
        });
      }
    }

    if (aborted) {
      // Stopped mid-page: release the lease without advancing the cursor so unprocessed items are not skipped.
      await ctx.docs
        .put<PayloadSweepState>(
          keys.workspace,
          PAYLOAD_SWEEP_KEY,
          { ...(activeCursor ? { cursor: activeCursor } : {}), until: ctx.now() },
          { condition: { version: claim.version } },
        )
        .catch(() => undefined);
      return { scanned, deleted, kept, errors, hasMore: true };
    }

    const nextState: PayloadSweepState = page.cursor
      ? { cursor: page.cursor, until: ctx.now() }
      : { until: ctx.now() + intervalMs };
    await ctx.docs.put<PayloadSweepState>(keys.workspace, PAYLOAD_SWEEP_KEY, nextState, {
      condition: { version: claim.version },
    });
    return { scanned, deleted, kept, errors, hasMore: Boolean(page.cursor) };
  } catch (error) {
    if (error instanceof ConditionFailedError) {
      return { scanned, deleted, kept, errors, hasMore: Boolean(startCursor) };
    }
    throw error;
  }
}

async function decidePayloadReclaim(
  ctx: AppContext,
  item: ObjectListItem,
  runId: string,
  pk: string,
  sk: string,
  ownerSk: string,
): Promise<ReclaimDecision> {
  const runDoc = await ctx.docs.get<StoredRun>(pk, sk);
  if (runDoc) return isTerminalRun(runDoc.data) ? "delete" : "keep";

  const ownerDoc = await ctx.docs.get<PayloadOwnerDoc>(pk, ownerSk);
  if (ownerDoc) return "keep";

  // Re-read `run#` once after seeing `payload#` absent so an atomic `admit()` transition
  // (create `run#`, delete `payload#`) between the two reads cannot be missed.
  const rechecked = await ctx.docs.get<StoredRun>(pk, sk);
  if (rechecked) return isTerminalRun(rechecked.data) ? "delete" : "keep";

  if (isPastLegacyRetention(item, runId, ctx.now())) return "delete";

  const tracked = await isTrackedPayload(ctx, item);
  if (tracked === null) return "gone";
  return tracked ? "delete" : "keep";
}

/** Starts the periodic background payload retention sweeper for the routines module. */
export function startPayloadSweeper(ctx: AppContext): { stop(): Promise<void> } {
  let stopped = false;
  let active: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (stopped || active || ctx.shutdownSignal.aborted) return;
    active = sweepPayloads(ctx, { stopped: () => stopped })
      .then(() => undefined)
      .catch((error) => {
        ctx.log("routines", "Could not sweep expired routine payloads; will retry.", {
          error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error),
        });
      })
      .finally(() => {
        active = undefined;
      });
  }, PAYLOAD_SWEEP_LEASE_MS).unref();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await active;
    },
  };
}
