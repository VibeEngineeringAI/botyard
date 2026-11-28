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
  // What had focus before it opened. Closing returns focus there natively; a dialog removed while open (one that
  // mounts per opening) does not, so the unmount below does it. Read during render, before an autoFocus field in
  // the same commit takes focus.
  const opener = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && typeof document !== "undefined") opener.current = document.activeElement;
  useEffect(() => {
    wasOpen.current = open;
  }, [open]);
  useEffect(
    () => () => {
      const back = opener.current;
      const lost = document.activeElement === null || document.activeElement === document.body || !document.activeElement.isConnected;
      if (back instanceof HTMLElement && back.isConnected && lost) back.focus();
    },
    [],
  );
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!open && d.open) {
      if (typeof d.close === "function") d.close();
      else d.removeAttribute("open");
    }
  }, [open]);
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
export function Drawer({ open, onClose, title, children, className, side = "right" }: Omit<ModalProps, "footer" | "description"> & { side?: "right" | "bottom" }) {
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
          ? "ml-auto h-dvh w-[min(360px,100vw)] border-l pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
          : "mt-auto h-auto max-h-[85dvh] w-screen rounded-t-panel border-t px-[env(safe-area-inset-left)] pb-[env(safe-area-inset-bottom)]",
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

/** The part of the viewport an element can show in: clipped by every scrolling or hidden-overflow ancestor. */
function visibleBounds(element: HTMLElement): Box {
  const bounds: Box = { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: window.innerHeight };
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const rect = node.getBoundingClientRect();
    if (style.overflowX !== "visible") {
      bounds.left = Math.max(bounds.left, rect.left);
      bounds.right = Math.min(bounds.right, rect.right);
    }
    if (style.overflowY !== "visible") {
      bounds.top = Math.max(bounds.top, rect.top);
      bounds.bottom = Math.min(bounds.bottom, rect.bottom);
    }
  }
  return bounds;
}

/**
 * A dropdown menu. `trigger` must be a button element; it gets the aria wiring.
 * Arrow keys move, Enter/Space selects, Esc closes and returns focus. The menu
 * opens below its trigger, aligned to one of its edges, and then moves itself
 * to stay on screen: a trigger near the left edge of a phone would otherwise
 * push an end-aligned menu off it.
 */
export function Menu({ trigger, items, align = "end" }: { trigger: ReactElement<Record<string, unknown>>; items: MenuItem[]; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [above, setAbove] = useState(false);

  // Before the browser paints the open menu, and again if the window changes, move it into view.
  useLayoutEffect(() => {
    if (!open) {
      setAbove(false);
      return;
    }
    const place = () => {
      const el = menu.current;
      const trigger = wrap.current;
      if (!el || !trigger) return;
      el.style.transform = "";
      const fit = fitWithin(el.getBoundingClientRect(), trigger.getBoundingClientRect(), visibleBounds(el));
      el.style.transform = fit.shiftX ? `translateX(${fit.shiftX}px)` : "";
      // Once above, stay above: measuring from there would flip it back and forth.
      if (fit.above) setAbove(true);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, above]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) wrap.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    itemRefs.current.find((el) => el && !el.disabled)?.focus();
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
    } else if (e.key === "Escape") {
      e.preventDefault();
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
          onKeyDown={onKeyDown}
          className={cn(
            // As wide as its longest item, but never wider than the screen.
            "absolute z-30 flex w-max min-w-[180px] max-w-[calc(100vw-16px)] flex-col rounded-panel border border-line bg-surface p-1",
            above ? "bottom-full mb-1" : "top-full mt-1",
            align === "end" ? "right-0" : "left-0",
          )}
        >
          {items.map((item, i) => [
            item.separatorBefore && <div key={`sep-${i}`} role="separator" className="my-1 h-px bg-line" />,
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
                "flex min-h-9 items-center rounded-control px-2.5 py-1.5 text-left text-[13px] hover:bg-sunken focus-visible:bg-sunken focus-visible:outline-none disabled:opacity-50 touch-target",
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
