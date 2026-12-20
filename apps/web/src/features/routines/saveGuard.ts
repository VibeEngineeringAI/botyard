import { useEffect, useRef, type RefObject } from "react";

/** Thrown instead of sending a save whose editor was closed (its draft discarded) before the request went out. */
export class SaveCancelled extends Error {
  constructor() {
    super("The editor was closed before this save was sent, so it was not sent.");
    this.name = "SaveCancelled";
  }
}

/** Thrown instead of sending a save that was still waiting its turn when a newer save of the same item was pressed. */
export class SaveSuperseded extends Error {
  constructor() {
    super("A newer save replaced this one before it was sent.");
    this.name = "SaveSuperseded";
  }
}

/**
 * True once the editor has unmounted: the author discarded the draft and left, or a save moved them on.
 * A save checks it right before sending (so one held back while offline is dropped, never replayed on
 * reconnect) and before any navigation when it answers (so a late answer never moves the author from
 * wherever they went).
 */
export function useEditorClosed(): RefObject<boolean> {
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  return closed;
}

/** Saves of one routine (the editor's and the list's Enabled switch) run one at a time, in the order pressed. */
export const routineSaveScope = (id: string) => ({ id: `routine-save:${id}` });

/**
 * After a save answered: the saved values, except fields edited again since `sent` went out, and the
 * `unsaved` fields, which the saved item does not carry (an inactive trigger's schedule, say) and whose
 * values in the form are only the author's.
 */
export function keepNewerEdits<D extends object>(current: D, sent: D, saved: D, unsaved: readonly (keyof D)[] = []): D {
  const out = { ...saved };
  for (const k of Object.keys(saved) as (keyof D)[]) {
    if (unsaved.includes(k) || current[k] !== sent[k]) out[k] = current[k];
  }
  return out;
}

/** The new base after a save: the saved values, with the `unsaved` fields as they were sent (so they don't read as edits). */
export function withUnsaved<D extends object>(saved: D, sent: D, unsaved: readonly (keyof D)[]): D {
  const out = { ...saved };
  for (const k of unsaved) out[k] = sent[k];
  return out;
}
