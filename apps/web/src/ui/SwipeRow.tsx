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
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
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

  const [dragX, setDragX] = useState<number | null>(null);
  const [rowWidth, setRowWidth] = useState(0);
  const drag = useRef<Drag | null>(null);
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

  // Close and forget a drag when the layout widens past the breakpoint.
  useEffect(() => {
    if (!wide) return;
    drag.current = null;
    setDragX(null);
    if (isOpen) setOpenId(null);
  }, [wide]);

  if (wide) return <div className={className}>{children}</div>;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (pointer.current !== null && pointer.current !== e.pointerId) return;
    forgetPointer();
    pointer.current = e.pointerId;
    const id = e.pointerId;
    release.current = (ev) => {
      if (ev.pointerId !== id) return;
      // The row's own handlers ran first; this only catches a lift it never heard.
      if (drag.current) {
        drag.current = null;
        setDragX(null);
      }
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
        drag.current = null;
        setDragX(null);
        if (isOpen) setOpenId(null);
        return;
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointers (tests) have nothing to capture.
      }
      setRowWidth(d.width);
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
      navigator.vibrate?.(10);
    }
    d.x = x;
    setDragX(x);
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== pointer.current) return;
    const d = drag.current;
    drag.current = null;
    if (!d || d.lock !== "x") return;
    const x = d.x;
    setDragX(null);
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
    drag.current = null;
    setDragX(null);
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

  const x = dragX ?? (isOpen ? -openWidth : 0);
  const reveal = can ? Math.max(0, -x) : 0;
  const full = can && reveal > (rowWidth || Infinity) * SWIPE.fullFraction;
  const shown = reveal >= openWidth;
  const transition = dragX !== null || reducedMotion ? "none" : "transform 260ms cubic-bezier(.2,.8,.2,1), width 260ms cubic-bezier(.2,.8,.2,1)";
  const secondaryWidth = full ? 0 : reveal / Math.max(1, actions.length);

  return (
    <div
      ref={(el) => register(id, el)}
      className={cn("relative overflow-hidden", className)}
      data-swipe-row={id}
      data-swipe-state={full ? "full" : isOpen ? "open" : dragX !== null ? "dragging" : "closed"}
    >
      {can && (
        <div
          data-swipe-actions=""
          aria-hidden={!shown}
          inert={!shown}
          className="absolute inset-y-0 right-0 flex overflow-hidden"
          style={{ width: reveal, transition }}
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
                  "flex h-full min-w-0 flex-col justify-center gap-1 overflow-hidden whitespace-nowrap px-0 text-[12px] font-semibold text-on-act",
                  toneBg[a.tone],
                  primary ? (full ? "items-start px-[22px]" : "items-center") : "items-center",
                )}
                style={{ flex: primary ? "1 1 0" : `0 0 ${secondaryWidth}px`, transition: reducedMotion ? "none" : "flex-basis 180ms ease" }}
              >
                {a.icon}
                {a.label}
              </button>
            );
          })}
        </div>
      )}
      <div
        className="relative touch-pan-y select-none bg-surface [-webkit-touch-callout:none] [&_a]:[-webkit-user-drag:none]"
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
