import type { Computer } from "@botyard/core";

/**
 * A stop the server answered without doing what was asked. The coordinator
 * answers a computer that is already stopped or failed with that computer as
 * it is: after a stop whose snapshot failed (state `failed`), pressing Stop
 * again returns 200 without stopping or saving anything.
 */
export class StopShortfall extends Error {}

/** Why `c`, as the stop answered it, is not the outcome asked for; null when it is. */
export function stopShortfall(c: Computer, snapshot: boolean): string | null {
  if (c.state !== "stopped") return `${c.name} did not stop as asked. ${c.error ?? `It is ${c.state}.`}`;
  if (snapshot && !c.lastSnapshot) return `${c.name} stopped, but no snapshot was saved.`;
  return null;
}

/** What to tell the user when the snapshot default changed since the dialog showed it. Nothing was sent. */
export function snapshotDefaultChangedNotice(snapshotOnShutdown: boolean): string {
  return `Saving a snapshot on stop was just turned ${snapshotOnShutdown ? "on" : "off"}. Nothing was sent. Check the snapshot choice and press Stop again.`;
}
