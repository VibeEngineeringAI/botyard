/**
 * Swipe a list row left to reveal actions behind it (phones and narrow
 * windows only; under the `shell` breakpoint). Thresholds follow the design
 * canvas's "Swipe anatomy" board:
 *
 * - The row follows the finger after 8 px, once sideways movement is more than
 *   1.5x the vertical; otherwise the list scrolls and an open row closes.
 * - Starts within 24 px of the screen's left edge belong to the system back gesture.
 * - Actions reveal proportionally; open is 84 px per action (168 for two).
 * - Released past 40% of the open width, or flicked left faster than 0.3 px/ms: snaps open.
 * - Past 60% of the row's width the primary (last, outermost) action fills the row,
 *   with a haptic tick on crossing either way, and letting go runs it.
 * - A row without actions (the viewer may not manage it) stretches up to 28 px and springs back.
 * - One row open at a time (`<SwipeList>`); a tap elsewhere or a scroll closes it, and a tap
 *   on the open row closes it instead of following its link.
 *
 * Swiping is only a shortcut: whatever the actions do must also be offered on
 * the item's own page. While a row is closed its actions are inert, hidden
 * from screen readers and the keyboard.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { BREAKPOINTS, useMediaQuery } from "../lib/media.ts";

export const SWIPE = {
  lockPx: 8,
  lockRatio: 1.5,
  edgePx: 24,
  actionPx: 84,
  snapFraction: 0.4,
  flickPxPerMs: 0.3,
  fullFraction: 0.6,
  rubberPx: 28,
} as const;

export interface SwipeAction {
  key: string;
  label: string;
  icon?: ReactNode;
  tone: "archive" | "delete" | "restore";
  onSelect: () => void;
}

const toneBg: Record<SwipeAction["tone"], string> = {
  archive: "bg-act-archive",
  delete: "bg-act-delete",
  restore: "bg-act-restore",
};

/** Stretch that approaches `SWIPE.rubberPx` however far the finger goes. */
function rubber(v: number): number {
  return SWIPE.rubberPx * (1 - Math.exp(-v / 90));
}

interface SwipeContextValue {
  openId: string | null;
  setOpenId: (id: string | null) => void;
  /** True when the pointer that is going down now closed an open row; its click must not navigate. */
  swallowRef: { current: boolean };
  register: (id: string, el: HTMLElement | null) => void;
}

const SwipeContext = createContext<SwipeContextValue | null>(null);

/** Wrap a list of `<SwipeRow>`s: keeps one row open at a time and closes it on a tap elsewhere or a scroll. */
export function SwipeList({ children }: { children: ReactNode }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const openRef = useRef<string | null>(null);
  openRef.current = openId;
  const swallowRef = useRef(false);
  const rows = useRef(new Map<string, HTMLElement>());
  const register = useCallback((id: string, el: HTMLElement | null) => {
    if (el) rows.current.set(id, el);
    else rows.current.delete(id);
  }, []);

  useEffect(() => {
    if (!openId) return;
    // Capture phase: runs before the row's own handlers, so they can see whether this tap closed something.
    const onDown = (e: globalThis.PointerEvent) => {
      const open = openRef.current ? rows.current.get(openRef.current) : undefined;
      const inside = !!open && open.contains(e.target as Node);
      swallowRef.current = !inside;
      if (!inside) setOpenId(null);
    };
    const onScroll = () => setOpenId(null);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [openId]);

  const value = useMemo(() => ({ openId, setOpenId, swallowRef, register }), [openId, register]);
  return <SwipeContext.Provider value={value}>{children}</SwipeContext.Provider>;
}

interface Drag {
  x0: number;
  y0: number;
  base: number;
  lock: "x" | "y" | null;
  lastX: number;
  lastT: number;
  vx: number;
  width: number;
  full: boolean;
  /** Where the row is now. */
  x: number;
}

/**
 * One row. `actions` sit behind it from left to right; the last is the primary
 * (full-swipe) action. Pass no actions for a row the viewer can't act on.
 * `children` is the row itself (usually a link) and must fill it.
 */
export function SwipeRow({ id, actions, children, className }: { id: string; actions: SwipeAction[]; children: ReactNode; className?: string }) {
  const ctx = useContext(SwipeContext);
  if (!ctx) throw new Error("SwipeRow must be inside <SwipeList>.");
  const wide = useMediaQuery(BREAKPOINTS.shell);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)") && typeof matchMedia === "function";
  const { openId, setOpenId, swallowRef, register } = ctx;
  const isOpen = openId === id;
  const can = actions.length > 0;
  const openWidth = SWIPE.actionPx * actions.length;

  /**
   * The finger's position is kept in refs and drawn straight onto the row (`paint`): a drag re-renders
   * only when it starts, when it crosses the full-swipe line and when it ends, not on every move.
   */
  const [dragging, setDragging] = useState(false);
  const [fullSwipe, setFullSwipe] = useState(false);
  const drag = useRef<Drag | null>(null);
  const fgRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const closedOther = useRef(false);
  const wasOpen = useRef(false);
  /**
   * The pointer that started the current gesture. Other pointers (a second finger)
   * are ignored until it lifts. A window listener forgets it even when it lifts
   * outside the row, where the row itself hears nothing.
   */
  const pointer = useRef<number | null>(null);
  const release = useRef<((e: globalThis.PointerEvent) => void) | null>(null);
  const forgetPointer = useCallback(() => {
    pointer.current = null;
    if (release.current) {
      window.removeEventListener("pointerup", release.current);
      window.removeEventListener("pointercancel", release.current);
      release.current = null;
    }
  }, []);
  useEffect(() => forgetPointer, [forgetPointer]);

  /** Ends a drag that did not open, close or run anything by itself. */
  const endDrag = () => {
    drag.current = null;
    setDragging(false);
    setFullSwipe(false);
  };

  // Close and forget a drag when the layout widens past the breakpoint.
  useEffect(() => {
    if (!wide) return;
    endDrag();
    if (isOpen) setOpenId(null);
  }, [wide]);

  // At rest (no finger on it), the row sits closed or open. Drawn after the commit that turned the
  // transition back on, so letting go animates from wherever the finger left it.
  const resting = isOpen ? -openWidth : 0;
  useLayoutEffect(() => {
    if (!dragging && !wide) paint(fgRef.current, actionsRef.current, resting, can, actions.length, 0);
  }, [dragging, resting, can, actions.length, wide]);

  if (wide) return <div className={className}>{children}</div>;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (pointer.current !== null && pointer.current !== e.pointerId) return;
    forgetPointer();
    pointer.current = e.pointerId;
    const id = e.pointerId;
    release.current = (ev) => {
      if (ev.pointerId !== id) return;
      // The row's own handlers ran first; this only catches a lift it never heard.
      if (drag.current) endDrag();
      forgetPointer();
    };
    window.addEventListener("pointerup", release.current);
    window.addEventListener("pointercancel", release.current);
    moved.current = false;
    wasOpen.current = isOpen;
    closedOther.current = swallowRef.current;
    swallowRef.current = false;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.clientX < SWIPE.edgePx) return;
    const now = Date.now();
    drag.current = {
      x0: e.clientX,
      y0: e.clientY,
      base: isOpen ? -openWidth : 0,
      lock: null,
      lastX: e.clientX,
      lastT: now,
      vx: 0,
      width: e.currentTarget.offsetWidth || window.innerWidth,
      full: false,
      x: isOpen ? -openWidth : 0,
    };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== pointer.current) return;
    const dx = e.clientX - d.x0;
    const dy = e.clientY - d.y0;
    if (!d.lock) {
      if (Math.abs(dx) < SWIPE.lockPx && Math.abs(dy) < SWIPE.lockPx) return;
      d.lock = Math.abs(dx) > SWIPE.lockRatio * Math.abs(dy) ? "x" : "y";
      if (d.lock === "y") {
        endDrag();
        if (isOpen) setOpenId(null);
        return;
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointers (tests) have nothing to capture.
      }
      setDragging(true);
    }
    moved.current = true;
    const now = Date.now();
    d.vx = (e.clientX - d.lastX) / Math.max(1, now - d.lastT);
    d.lastX = e.clientX;
    d.lastT = now;
    let x = d.base + dx;
    if (x > 0) x = rubber(x);
    else if (!can) x = -rubber(-x);
    const full = can && -x > d.width * SWIPE.fullFraction;
    if (full !== d.full) {
      d.full = full;
      setFullSwipe(full);
      navigator.vibrate?.(10);
    }
    d.x = x;
    paint(fgRef.current, actionsRef.current, x, can, actions.length, full ? d.width : 0);
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== pointer.current) return;
    const d = drag.current;
    drag.current = null;
    if (!d || d.lock !== "x") return;
    const x = d.x;
    endDrag();
    if (can && -x > d.width * SWIPE.fullFraction) {
      setOpenId(null);
      actions[actions.length - 1]!.onSelect();
      return;
    }
    const open = can && d.vx < SWIPE.flickPxPerMs && (-x > openWidth * SWIPE.snapFraction || d.vx < -SWIPE.flickPxPerMs);
    if (open) setOpenId(id);
    else if (isOpen) setOpenId(null);
  };

  const onPointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== pointer.current) return;
    endDrag();
  };

  const onClickCapture = (e: MouseEvent) => {
    // Only the row itself: the action buttons behind it handle their own clicks.
    if ((e.target as HTMLElement).closest("[data-swipe-actions]")) return;
    if (moved.current || closedOther.current || wasOpen.current || isOpen) {
      e.preventDefault();
      e.stopPropagation();
      // A mouse drag ends in a click too: that one leaves the row as the drag left it.
      if (isOpen && !moved.current) setOpenId(null);
    }
    moved.current = false;
    closedOther.current = false;
    wasOpen.current = false;
  };

  // While a finger is on the row, its position lives in `drag` and `paint` draws it; a render meanwhile
  // (the drag starting, the full-swipe line crossed) draws the same thing.
  const x = dragging && drag.current ? drag.current.x : resting;
  const reveal = can ? Math.max(0, -x) : 0;
  const shown = reveal >= openWidth;
  const transition = dragging || reducedMotion ? "none" : "transform 260ms cubic-bezier(.2,.8,.2,1)";
  const rowWidthNow = drag.current?.width ?? 0;

  return (
    <div
      ref={(el) => register(id, el)}
      className={cn("relative overflow-hidden", className)}
      data-swipe-row={id}
      data-swipe-state={fullSwipe ? "full" : isOpen ? "open" : dragging ? "dragging" : "closed"}
    >
      {can && (
        <div
          ref={actionsRef}
          data-swipe-actions=""
          aria-hidden={!shown}
          inert={!shown}
          className="absolute inset-0 overflow-hidden"
        >
          {actions.map((a, i) => {
            const primary = i === actions.length - 1;
            return (
              <button
                key={a.key}
                type="button"
                tabIndex={shown ? undefined : -1}
                onClick={() => {
                  setOpenId(null);
                  a.onSelect();
                }}
                className={cn(
                  // As wide as the row and slid in from the right: each shows the slice up to the next one,
                  // which is drawn over it. Moving only `transform` keeps the drag off layout.
                  "absolute inset-y-0 left-0 flex w-full overflow-hidden whitespace-nowrap px-0 text-[12px] font-semibold text-on-act will-change-transform",
                  toneBg[a.tone],
                )}
                style={{ transform: actionTransform(i, actions.length, reveal, fullSwipe ? rowWidthNow : 0), transition }}
              >
                <span
                  className={cn(
                    "flex h-full flex-col justify-center gap-1",
                    primary && fullSwipe ? "items-start px-[22px]" : "items-center",
                  )}
                  style={primary && fullSwipe ? undefined : { width: SWIPE.actionPx }}
                >
                  {a.icon}
                  {a.label}
                </span>
              </button>
            );
          })}
        </div>
      )}
      <div
        ref={fgRef}
        className="relative touch-pan-y select-none bg-surface will-change-transform [-webkit-touch-callout:none] [&_a]:[-webkit-user-drag:none]"
        style={{ transform: x ? `translateX(${x}px)` : undefined, transition }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onClickCapture={onClickCapture}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * Where action `i` of `count` sits when `reveal` px of them show: they share the revealed strip equally,
 * each from its left edge. In a full swipe (`fullWidth`, the row's width) the primary (last) action fills
 * it and the others are pushed out of sight.
 */
function actionTransform(i: number, count: number, reveal: number, fullWidth: number): string {
  if (fullWidth > 0) return i === count - 1 ? `translateX(calc(100% - ${reveal}px))` : "translateX(100%)";
  return `translateX(calc(100% - ${reveal - (i * reveal) / Math.max(1, count)}px))`;
}

/** Draws the row and its actions at `x` without a render. */
function paint(fg: HTMLElement | null, actions: HTMLElement | null, x: number, can: boolean, count: number, fullWidth: number) {
  if (fg) fg.style.transform = x ? `translateX(${x}px)` : "";
  if (!actions) return;
  const reveal = can ? Math.max(0, -x) : 0;
  const buttons = actions.children;
  for (let i = 0; i < buttons.length; i++) (buttons[i] as HTMLElement).style.transform = actionTransform(i, count, reveal, fullWidth);
}
