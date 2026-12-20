import type { Computer, StopOutcome } from "@botyard/core";
import { ApiError } from "../../lib/api.ts";

/**
 * A stop the server answered without doing what was asked. The coordinator
 * answers a computer that is already stopped or failed with that computer as
 * it is: after a stop whose snapshot failed (state `failed`), pressing Stop
 * again returns 200 without stopping or saving anything.
 */
export class StopShortfall extends Error {}

/**
 * What a stop answer shows about the request: `stopped` (this request stopped it,
 * with a snapshot when one was asked for), `already` (it was stopped before and
 * nothing was asked that this request had to do), or `shortfall` (not what was
 * asked; the message says why).
 *
 * The server's `outcome` says what this request did. Without it (a server from
 * before `outcome`), a snapshot counts only when the computer's snapshot changed
 * from `priorSnapshotKey`, the one it had before the request; an unchanged one
 * could be older than this stop, so it is reported as unconfirmed.
 */
export type StopVerdict = { kind: "stopped" } | { kind: "already" | "shortfall"; message: string };

export function stopVerdict(c: Computer & { outcome?: StopOutcome }, snapshot: boolean, priorSnapshotKey?: string): StopVerdict {
  const { outcome } = c;
  if (c.state !== "stopped") return { kind: "shortfall", message: `${c.name} did not stop as asked. ${c.error ?? `It is ${c.state}.`}` };
  if (outcome && !outcome.stopped) {
    return snapshot
      ? { kind: "shortfall", message: `${c.name} was already stopped, so this request did nothing and no snapshot was saved.` }
      : { kind: "already", message: `${c.name} was already stopped.` };
  }
  if (snapshot) {
    const saved = outcome ? outcome.snapshot !== "none" : !!c.lastSnapshot && c.lastSnapshot.key !== priorSnapshotKey;
    if (!saved) {
      return {
        kind: "shortfall",
        message: outcome ? `${c.name} stopped, but no snapshot was saved.` : `${c.name} stopped, but the server did not confirm that a snapshot was saved.`,
      };
    }
  }
  return { kind: "stopped" };
}

/** The message for a stop answer that is not the outcome asked for; null when it is. */
export function stopShortfall(c: Computer & { outcome?: StopOutcome }, snapshot: boolean, priorSnapshotKey?: string): string | null {
  const v = stopVerdict(c, snapshot, priorSnapshotKey);
  return v.kind === "stopped" ? null : v.message;
}

/**
 * A stop request that may have reached the coordinator although no answer was
 * read: the connection failed (before or after sending; the browser cannot say
 * which), the body could not be read, or a proxy gave up waiting (502/503/504).
 */
export function answerLost(err: unknown): boolean {
  if (!(err instanceof ApiError)) return !(err instanceof DOMException && err.name === "AbortError");
  return err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504 || err.code === "bad_response";
}

/** What to tell the user when the policy changed since the dialog showed it. Nothing was sent. */
export function policyChangedNotice(snapshotOnShutdown: boolean, refusedByServer = false): string {
  const what = refusedByServer ? "The coordinator refused the stop, so nothing was stopped." : "Nothing was sent.";
  return `The workspace policy changed: snapshots on shutdown are now ${snapshotOnShutdown ? "on" : "off"}. ${what} Check the snapshot choice and press Stop again.`;
}
