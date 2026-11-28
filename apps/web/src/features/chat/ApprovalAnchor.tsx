import { useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * One element around a tool call that needed approval, for its whole life (request, decision, result), so keyboard
 * focus survives the approval card being replaced by the finished call.
 *
 * The card moves focus here itself before it disables a pressed button. Anything else focused in the card (an
 * expanded parameter, its disclosure, the request text) is removed along with the card when the result or denial
 * arrives; focus then moves to the finished call's own Expand/Collapse button, or to this group when the call has
 * nothing to expand, never to the page body.
 */
export function ApprovalAnchor({ label, resolved, children }: { label: string; resolved: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Whether keyboard focus is in this call, kept true when the focused element is removed by a re-render.
  const focusInside = useRef(false);

  useLayoutEffect(() => {
    const anchor = ref.current;
    if (!resolved || !anchor || !focusInside.current) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    (anchor.querySelector<HTMLElement>("button[aria-expanded]") ?? anchor).focus({ preventScroll: true });
  }, [resolved]);

  return (
    <div
      ref={ref}
      data-approval-anchor
      tabIndex={-1}
      role="group"
      aria-label={label}
      onFocus={() => (focusInside.current = true)}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        // Removing the focused element can fire a blur (Chromium does); only a move to somewhere still on the page
        // means the person left.
        const left = e.target;
        queueMicrotask(() => {
          if (left.isConnected && !ref.current?.contains(document.activeElement)) focusInside.current = false;
        });
      }}
      className="rounded-panel outline-none focus-visible:outline-2 focus-visible:outline-accent"
    >
      {children}
    </div>
  );
}
