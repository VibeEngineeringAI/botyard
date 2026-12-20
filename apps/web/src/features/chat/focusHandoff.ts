/**
 * Keeps keyboard focus when the control that had it is removed by the work it started, e.g. a
 * "Try again" that disappears once what it retried has loaded. Without this the browser drops
 * focus to the page body and a keyboard or screen reader user starts over from the top.
 *
 * `hand(from, target)`: if `from` leaves the page while focus is lost (on the body), focus moves
 * to `target()` without scrolling. If the person moves focus anywhere else first, nothing is taken
 * from them. While `from` stays on the page (a retry that failed), focus stays on it.
 */
import { createContext, useCallback, useEffect, useLayoutEffect, useRef } from "react";

export type HandFocus = (from: HTMLElement, target: () => HTMLElement | null) => void;

export const FocusHandoffContext = createContext<HandFocus | undefined>(undefined);

/** Call in the component whose renders remove `from`; it checks after every commit. */
export function useFocusHandoff(): HandFocus {
  const pending = useRef<{ from: HTMLElement; target: () => HTMLElement | null } | null>(null);

  useEffect(() => {
    const moved = (event: FocusEvent) => {
      if (pending.current && event.target !== pending.current.from) pending.current = null;
    };
    document.addEventListener("focusin", moved);
    return () => document.removeEventListener("focusin", moved);
  }, []);

  // No deps: whichever commit removes `from`, focus is restored before the browser paints.
  useLayoutEffect(() => {
    const p = pending.current;
    if (!p || p.from.isConnected) return;
    pending.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    focusRow(p.target());
  });

  return useCallback((from, target) => {
    pending.current = { from, target };
  }, []);
}

/** The history row of a message, as ThreadPage marks it. */
export function messageRow(messageId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
}

/** Focuses a row's message (its article when it has one) without scrolling it into view. */
export function focusRow(row: HTMLElement | null) {
  if (!row) return;
  const el = row.querySelector<HTMLElement>("article") ?? (row.firstElementChild as HTMLElement | null) ?? row;
  if (!el.hasAttribute("tabindex")) el.tabIndex = -1;
  el.focus({ preventScroll: true });
}
