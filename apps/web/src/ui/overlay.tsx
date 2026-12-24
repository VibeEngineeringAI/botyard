/**
 * Dialog and Drawer use the native <dialog> element (focus trap, Esc, inert
 * background for free). Menu and Tooltip are small hand-rolled popovers.
 */
import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { cn } from "../lib/cn.ts";
import { closeModalDialog, showModalDialog } from "../lib/modals.ts";
import { IconButton } from "./controls.tsx";
import { Icon } from "./icons.tsx";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  /**
   * Makes the body and footer one form, so Enter in a field submits it. Give
   * the footer's primary button `type="submit"`.
   */
  onSubmit?: () => void;
}

function useNativeDialog(open: boolean) {
  const ref = useRef<HTMLDialogElement>(null);
  // What had focus before it opened, read during render (before an autoFocus field in the same commit takes focus).
  // Closing returns focus there natively; a dialog removed while open does not, so the unmount below does it.
  const opener = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && typeof document !== "undefined") opener.current = document.activeElement;
  useEffect(() => {
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      showModalDialog(d);
    } else if (!open && d.open) {
      closeModalDialog(d);
    }
  }, [open]);
  // Unmounting while open (a page that renders the dialog conditionally) takes it out of the top layer.
  useEffect(() => {
    const d = ref.current;
    return () => {
      if (d?.open) closeModalDialog(d);
      // Only a dialog removed while open gives focus back; one that had closed already did so when it closed.
      if (!wasOpen.current) return;
      const back = opener.current;
      const lost = document.activeElement === null || document.activeElement === document.body || !document.activeElement.isConnected;
      if (back instanceof HTMLElement && back.isConnected && lost) back.focus();
    };
  }, []);
  return ref;
}

export function Dialog({ open, onClose, title, description, children, footer, className, onSubmit }: ModalProps) {
  const ref = useNativeDialog(open);
  const titleId = useId();
  const descId = useId();
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        // A click on the backdrop lands on the <dialog> itself.
        if (e.target === e.currentTarget) onClose();
      }}
      className={cn(
        "m-auto w-[min(520px,calc(100vw-32px))] max-h-[calc(100dvh-32px)] rounded-panel border border-line bg-surface p-0 text-ink backdrop:bg-scrim",
        className,
      )}
    >
      {open && (
        <div className="flex max-h-[calc(100dvh-34px)] flex-col">
          <div className="flex items-start gap-3 border-b border-line px-5 py-4">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <h2 id={titleId} className="m-0 font-display text-[18px] font-semibold">
                {title}
              </h2>
              {description && (
                <p id={descId} className="m-0 text-[13px] text-subtle">
                  {description}
                </p>
              )}
            </div>
            <IconButton label="Close" size="sm" onClick={onClose}>
              <Icon.Close size={16} />
            </IconButton>
          </div>
          <DialogBody onSubmit={onSubmit}>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
            {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
          </DialogBody>
        </div>
      )}
    </dialog>
  );
}

function DialogBody({ onSubmit, children }: { onSubmit?: () => void; children: ReactNode }) {
  if (!onSubmit) return <>{children}</>;
  return (
    <form
      noValidate
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}

/** A sheet sliding from the right (or bottom on phones). */
export function Drawer({
  open,
  onClose,
  title,
  children,
  className,
  side = "right",
  wide = false,
}: Omit<ModalProps, "footer" | "description"> & { side?: "right" | "bottom"; wide?: boolean }) {
  const ref = useNativeDialog(open);
  const titleId = useId();
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className={cn(
        "m-0 max-h-none max-w-none border-line bg-surface p-0 text-ink backdrop:bg-scrim",
        side === "right"
          ? cn(
              "ml-auto h-[var(--app-height,100dvh)] border-l pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]",
              wide ? "w-[min(560px,100vw)]" : "w-[min(360px,100vw)]",
            )
          : "mt-auto h-auto max-h-[min(85dvh,calc(var(--app-height,100dvh)-24px))] w-screen rounded-t-panel border-t px-[env(safe-area-inset-left)] pb-[env(safe-area-inset-bottom)]",
        className,
      )}
    >
      {open && (
        <div className="flex h-full max-h-[inherit] flex-col">
          <div className="flex min-h-14 items-center gap-3 border-b border-line px-4">
            <h2 id={titleId} className="m-0 flex-1 truncate font-display text-[16px] font-semibold">
              {title}
            </h2>
            <IconButton label="Close" onClick={onClose}>
              <Icon.Close size={18} />
            </IconButton>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        </div>
      )}
    </dialog>
  );
}

export interface MenuItem {
  label: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Draws a separator line above this item. */
  separatorBefore?: boolean;
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * How to move a popover so it stays inside `bounds`: a sideways shift in
 * pixels, and whether to open above its trigger instead of below. It opens
 * above only when it does not fit below and does fit above.
 */
export function fitWithin(popover: Box, trigger: Box, bounds: Box, margin = 8): { shiftX: number; above: boolean } {
  let shiftX = 0;
  if (popover.right > bounds.right - margin) shiftX = bounds.right - margin - popover.right;
  // The left edge wins on a screen too narrow for both: text starts there.
  if (popover.left + shiftX < bounds.left + margin) shiftX = bounds.left + margin - popover.left;
  const height = popover.bottom - popover.top;
  const gap = popover.top - trigger.bottom;
  const above = popover.bottom > bounds.bottom - margin && trigger.top - gap - height >= bounds.top + margin;
  return { shiftX, above };
}

function viewportBox(): Box {
  // clientWidth leaves out a vertical scrollbar; it is 0 where nothing is laid out.
  return { left: 0, top: 0, right: document.documentElement.clientWidth || window.innerWidth, bottom: window.innerHeight };
}

// Some environments without layout (happy-dom) report an empty string for unset overflow.
const clips = (overflow: string) => overflow !== "visible" && overflow !== "";

/** The part of the viewport an element can show in: clipped by every scrolling or hidden-overflow ancestor. */
function visibleBounds(element: HTMLElement): Box {
  const bounds: Box = viewportBox();
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    const clipsX = clips(style.overflowX);
    const clipsY = clips(style.overflowY);
    if (!clipsX && !clipsY) continue;
    const rect = node.getBoundingClientRect();
    if (clipsX) {
      bounds.left = Math.max(bounds.left, rect.left);
      bounds.right = Math.min(bounds.right, rect.right);
    }
    if (clipsY) {
      bounds.top = Math.max(bounds.top, rect.top);
      bounds.bottom = Math.min(bounds.bottom, rect.bottom);
    }
  }
  return bounds;
}

/**
 * Where to put a fixed-position popover of `size` next to `trigger`, inside
 * `viewport`: below the trigger, aligned to one of its edges, moved sideways to
 * stay on screen, above the trigger when only that fits, and otherwise on the
 * roomier side with `maxHeight` set so it scrolls instead of running off.
 */
export function placePopover(
  size: { width: number; height: number },
  trigger: Box,
  viewport: Box,
  align: "start" | "end",
  gap = 4,
  margin = 8,
): { left: number; top: number; maxHeight?: number } {
  const left = align === "end" ? trigger.right - size.width : trigger.left;
  const below: Box = { left, right: left + size.width, top: trigger.bottom + gap, bottom: trigger.bottom + gap + size.height };
  const fit = fitWithin(below, trigger, viewport, margin);
  const x = left + fit.shiftX;
  if (fit.above) return { left: x, top: trigger.top - gap - size.height };
  if (below.bottom <= viewport.bottom - margin) return { left: x, top: below.top };
  const roomBelow = viewport.bottom - margin - below.top;
  const roomAbove = trigger.top - gap - (viewport.top + margin);
  if (roomAbove > roomBelow) {
    const height = Math.max(roomAbove, 0);
    return { left: x, top: trigger.top - gap - height, maxHeight: height };
  }
  return { left: x, top: below.top, maxHeight: Math.max(roomBelow, 0) };
}

function intersects(a: Box, b: Box): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * A dropdown menu. `trigger` must be a button element; it gets the aria wiring.
 * Arrow keys, Home and End move, Enter/Space selects, Esc closes and returns
 * focus, Tab and a press outside close it. The menu opens in the browser's top
 * layer (a manual popover) at a fixed position beside its trigger, so tables,
 * scrolling lists and dialogs that clip their overflow cannot cut it off. It
 * follows the trigger when anything scrolls or the window resizes, and closes
 * once the trigger itself is scrolled out of sight. It stays the trigger's DOM
 * child, so focus-within, hover and outside-press checks still see it there.
 */
export function Menu({ trigger, items, align = "end" }: { trigger: ReactElement<Record<string, unknown>>; items: MenuItem[]; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) wrap.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
  }, []);

  // Before the browser paints the open menu, lift it into the top layer and place it; follow the trigger after.
  useLayoutEffect(() => {
    if (!open) return;
    const el = menu.current;
    if (!el) return;
    if (typeof el.showPopover === "function" && !el.matches(":popover-open")) el.showPopover();
    const place = () => {
      const anchor = wrap.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      // Close once the trigger is gone from the layout (a layout switch on resize) or scrolled out of its pane.
      const sized = rect.width > 0 || rect.height > 0;
      if (anchor.getClientRects().length === 0 || (sized && !intersects(rect, visibleBounds(anchor)))) {
        close(false);
        return;
      }
      // Measure at full height, then cap it again; keep where a long menu was scrolled to.
      const scrolled = el.scrollTop;
      el.style.maxHeight = "";
      const spot = placePopover({ width: el.offsetWidth, height: el.offsetHeight }, rect, viewportBox(), align);
      el.style.left = `${spot.left}px`;
      el.style.top = `${spot.top}px`;
      if (spot.maxHeight !== undefined) el.style.maxHeight = `${spot.maxHeight}px`;
      el.scrollTop = scrolled;
    };
    place();
    // Items whose labels change while it is open (a reason appearing) change its size.
    const resized = typeof ResizeObserver === "function" ? new ResizeObserver(() => place()) : null;
    resized?.observe(el, { box: "border-box" });
    const onScroll = (e: Event) => {
      // The menu's own scrolling does not move its trigger.
      if (e.target instanceof Node && el.contains(e.target)) return;
      place();
    };
    window.addEventListener("resize", place);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      resized?.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [open, align, close]);

  useEffect(() => {
    if (!open) return;
    // With nothing to pick, focus the menu itself so Esc and Tab still reach it.
    (itemRefs.current.find((el) => el && !el.disabled) ?? menu.current)?.focus();
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open, close]);

  const onKeyDown = (e: KeyboardEvent) => {
    const els = itemRefs.current.filter((el): el is HTMLButtonElement => !!el && !el.disabled);
    const i = els.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      els[(i + 1) % els.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      els[(i - 1 + els.length) % els.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      els[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      els[els.length - 1]?.focus();
    } else if (e.key === "Escape") {
      // Only the menu closes, not a dialog it sits in.
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab") {
      close(false);
    }
  };

  return (
    <div ref={wrap} className="relative inline-flex">
      {cloneElement(trigger, {
        "aria-haspopup": "menu",
        "aria-expanded": open,
        "aria-controls": open ? menuId : undefined,
        onClick: () => setOpen((o) => !o),
      })}
      {open && (
        <div
          ref={menu}
          id={menuId}
          role="menu"
          popover="manual"
          tabIndex={-1}
          onKeyDown={onKeyDown}
          // Placed by the layout effect before paint; until then it sits at the corner, unseen.
          style={{ left: 0, top: 0, right: "auto", bottom: "auto" }}
          // As wide as its longest item, but never wider than the screen.
          className="fixed z-50 m-0 flex h-auto w-max min-w-[180px] max-w-[calc(100vw-16px)] flex-col overflow-y-auto rounded-panel border border-line bg-surface p-1 text-ink outline-none"
        >
          {items.map((item, i) => [
            item.separatorBefore && <div key={`sep-${i}`} role="separator" className="my-1 h-px shrink-0 bg-line" />,
            <button
              key={i}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                close(true);
                item.onSelect();
              }}
              className={cn(
                "flex min-h-9 shrink-0 items-center rounded-control px-2.5 py-1.5 text-left text-[13px] hover:bg-sunken focus-visible:bg-sunken focus-visible:-outline-offset-2 disabled:opacity-50 touch-target",
                item.danger ? "text-danger" : "text-ink",
              )}
            >
              {item.label}
            </button>,
          ])}
        </div>
      )}
    </div>
  );
}

/** Shows `content` on hover and keyboard focus of the child. */
export function Tooltip({ content, children, side = "top" }: { content: ReactNode; children: ReactElement<Record<string, unknown>>; side?: "top" | "bottom" }) {
  const id = useId();
  return (
    <span className="group/tt relative inline-flex">
      {cloneElement(children, { "aria-describedby": id })}
      <span
        id={id}
        role="tooltip"
        className={cn(
          "pointer-events-none absolute left-1/2 z-40 -translate-x-1/2 whitespace-nowrap rounded-control bg-ink px-2 py-1 text-[12px] text-surface opacity-0 transition-opacity",
          "group-hover/tt:opacity-100 group-focus-within/tt:opacity-100",
          side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5",
        )}
      >
        {content}
      </span>
    </span>
  );
}
