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
 * A save checks it right before sending (so one still waiting its turn is dropped, never sent later) and
 * before any toast or navigation when it answers (so a late answer never moves the author from wherever they went).
 */
export function useEditorClosed(): RefObject<boolean> {
  const closed = useRef(false);
  useEffect(() => {
    // Reset on setup: StrictMode runs cleanup and setup once more on mount.
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  return closed;
}

/**
 * The TanStack mutation `scope` for saves of one item: saves of an existing item go out one at a time, in
 * the order pressed, also across remounts of its editor, so an earlier save can't land after a later one.
 * A new item has no scope. Each create form is its own item, and one shared "new" scope would hold a
 * reopened form's Create behind an abandoned one still on its way. `useSaveGuard` keeps a form to one
 * Create at a time instead.
 */
export const saveScope = (kind: string, id: string | undefined) => (id === undefined ? undefined : { id: `${kind}-save:${id}` });

/** The checks one editor's save mutation makes. */
export function useSaveGuard() {
  const closed = useEditorClosed();
  const latest = useRef(0);
  // A ref, not the render-time `isPending`, which is only current once React has re-rendered after the
  // first submit (two submits in one tick both see it false). This flag holds from the moment Create is pressed.
  const creating = useRef(false);
  return {
    closed,
    /**
     * Called when Save or Create is pressed. Returns the press number to send with the save, or undefined
     * when a Create from this form is already on its way (a second one would make a second item).
     */
    press(create: boolean): number | undefined {
      if (create) {
        if (creating.current) return undefined;
        creating.current = true;
      }
      return ++latest.current;
    },
    /** First thing in `mutationFn`: throws instead of sending a save the author no longer wants sent. */
    check(press: number) {
      if (closed.current) throw new SaveCancelled();
      // Still waiting its turn when a newer save was pressed: that one carries the latest draft.
      if (press !== latest.current) throw new SaveSuperseded();
    },
    /** From the mutation's `onError`: nothing was created, so Create may be pressed again. */
    failed() {
      creating.current = false;
    },
  };
}

/** After a save answered: the saved values, except fields edited again since `sent` went out. */
export function keepNewerEdits<D extends object>(current: D, sent: D, saved: D): D {
  const out = { ...saved };
  for (const k of Object.keys(saved) as (keyof D)[]) {
    if (current[k] !== sent[k]) out[k] = current[k];
  }
  return out;
}
