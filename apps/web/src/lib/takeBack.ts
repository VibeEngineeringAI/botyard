/**
 * The lifecycle of a dialog (or drawer, or inline confirmation) whose action is a discardable mutation, as
 * DeleteBotDialog does it: whatever takes the dialog off the screen takes back an action still waiting for the
 * connection, so a confirmed action the person then cancelled, closed or navigated away from is never sent.
 */
import { useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { DiscardResult } from "./discardable.ts";

/** What this needs of a `useDiscardableMutation` result. */
export interface TakeBackable {
  discard: () => DiscardResult;
  busy: () => boolean;
  isPending: boolean;
  isPaused: boolean;
  /** A request is really on its way; without it, pending and not paused counts as sending. */
  isSending?: boolean;
}

/**
 * `visible`: the dialog is on the screen. `actions`: its discardable mutations. `onClose`: takes the dialog away.
 *
 * - `close()` for Cancel, Close, Escape and the backdrop: discards what is waiting and closes, unless a request is
 *   already on its way (it can't be called back, so the dialog stays until it answers);
 * - closing by the caller, unmounting and a route change discard what is waiting too (a route change also closes,
 *   for layouts that keep the dialog mounted and only hide it);
 * - `shown.current` is false once the dialog has gone: a request already sent then reports its outcome as a toast
 *   and should not take the person anywhere;
 * - `once(start)` runs `start` only when nothing is waiting or on its way: two clicks in the same tick come before
 *   the buttons re-render as disabled;
 * - `paused`: an action is waiting for the connection; `sending`: a request is on its way (disable Cancel).
 */
export function useTakeBack(visible: boolean, actions: readonly TakeBackable[], onClose: () => void) {
  const latest = useRef({ actions, onClose });
  useLayoutEffect(() => {
    latest.current = { actions, onClose };
  });
  const shown = useRef(false);

  // True when a request is already on its way. Every waiting action is discarded either way.
  const discardAll = useCallback(() => {
    let sent = false;
    for (const a of latest.current.actions) if (a.discard() === "sent") sent = true;
    return sent;
  }, []);

  useEffect(() => {
    if (!visible) return;
    shown.current = true;
    return () => {
      shown.current = false;
      discardAll();
    };
  }, [visible, discardAll]);

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    if (!shown.current) return;
    shown.current = false;
    discardAll();
    latest.current.onClose();
  }, [pathname, discardAll]);

  const close = useCallback(() => {
    if (discardAll()) return;
    latest.current.onClose();
  }, [discardAll]);

  const once = useCallback((start: () => void) => {
    if (!latest.current.actions.some((a) => a.busy())) start();
  }, []);

  return {
    shown,
    close,
    once,
    paused: actions.some((a) => a.isPaused),
    sending: actions.some((a) => a.isSending ?? (a.isPending && !a.isPaused)),
  };
}
