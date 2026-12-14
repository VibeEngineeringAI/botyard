import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChatMessage } from "./types.ts";
import { Button, Icon, Spinner } from "../../ui/index.ts";

/**
 * Rows on screen and where they were, so a later layout can put them back under the reader.
 * Several rows, because one of them may be replaced in the same commit (a pending message
 * becoming a stored one, an error notice going away).
 */
type Anchor = { rows: { row: Element; offset: number }[]; scrollTop: number };
const ANCHOR_ROWS = 4;

/** A row that takes up space in the column: not hidden, and not a dialog (open ones float above). */
const inFlow = (el: Element) => el.tagName !== "DIALOG" && el.getClientRects().length > 0;

/**
 * What a row of the column lays out as, or null when it takes no space. A `display: contents`
 * wrapper has no box of its own: the one element inside it stands in for it.
 */
function boxOf(row: Element): Element | null {
  if (inFlow(row)) return row;
  const inner = row.tagName === "DIALOG" ? null : row.firstElementChild;
  return inner && inFlow(inner) ? inner : null;
}

/** Near enough to the bottom to keep following new messages. */
const STICK_SLACK = 80;

/**
 * The scrolling message column. Sticks to the bottom while the user is at the
 * bottom; once they scroll up it stays put and offers "Jump to latest".
 *
 * "Stays put" is kept by an anchor rather than by height arithmetic: the first
 * row under the top edge is remembered after every scroll and every layout, and
 * whenever content changes (older messages prepended, a stream growing, an image
 * loading, the viewport resizing) that row is scrolled back to the same offset.
 * While the view follows the bottom there is no place to hold, so no row is
 * looked up at all: a streaming answer costs a scroll to the bottom per chunk.
 * The anchor is taken again as soon as the view leaves the bottom.
 * Several changes can land in any order (a stream chunk while an older page is
 * still loading, then the page) and each is corrected on its own. Rows stay in
 * the DOM, so screen readers, focus, find in page and copying are unaffected.
 * Chromium's own scroll anchoring is turned off so it does not correct twice.
 */
export function ThreadScroller({
  children,
  contentKey,
  liveMessage,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  header,
  notice,
}: {
  children: ReactNode;
  /** Changes when rows are added or their status changes. */
  contentKey: string | number;
  /** Immutable SDK snapshot, replaced as parts stream in. */
  liveMessage?: ChatMessage;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  header?: ReactNode;
  /** Shown under the "Load earlier" control when messages could not be loaded; it brings its own retry. */
  notice?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const anchor = useRef<Anchor | null>(null);
  /** The scroll position and height as of our last look, to tell the user's scrolling from layout changes. */
  const seen = useRef({ scrollTop: 0, scrollHeight: 0 });
  const [showJump, setShowJump] = useState(false);
  const loadButtonFocused = useRef(false);
  const loadRequested = useRef(false);
  const loadButton = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const hadNotice = useRef(false);

  /** Remembers the scroll position and height as they are now. */
  const see = (el: HTMLElement) => {
    seen.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
  };

  /** Remembers the position and the first row under the top edge, as they are now. */
  const remember = useCallback(() => {
    const el = ref.current;
    const column = columnRef.current;
    if (!el || !column) return;
    see(el);
    const top = el.getBoundingClientRect().top;
    const rows = column.children;
    // The header and the "Load earlier" control come first and are not messages.
    let lo = 0;
    while (lo < rows.length && rows[lo]!.hasAttribute("data-scroll-skip")) lo++;
    // Rows are stacked top to bottom: binary search for the first one still showing,
    // stepping over rows that have no box (a closed checkpoint drawer, say).
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      let probe = mid;
      let box: Element | null = null;
      while (probe < hi && !(box = boxOf(rows[probe]!))) probe++;
      if (!box) hi = mid;
      else if (box.getBoundingClientRect().bottom > top) hi = probe;
      else lo = probe + 1;
    }
    const found: Anchor["rows"] = [];
    for (let i = lo; i < rows.length && found.length < ANCHOR_ROWS; i++) {
      const box = boxOf(rows[i]!);
      if (box) found.push({ row: box, offset: box.getBoundingClientRect().top - top });
    }
    anchor.current = found.length ? { rows: found, scrollTop: el.scrollTop } : null;
  }, []);

  /**
   * The user scrolled since we last looked but the scroll event has not arrived yet.
   * Decide with the height they saw, not the one the new content just made.
   */
  const noticeUserScroll = (el: HTMLElement) => {
    if (el.scrollTop === seen.current.scrollTop) return;
    // Content shrinking under a view at the bottom pulls scrollTop up too; that is not the user leaving.
    // Allow a pixel of rounding at fractional zoom.
    const clampedAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    const nearBottom = clampedAtBottom || seen.current.scrollHeight - el.scrollTop - el.clientHeight < STICK_SLACK;
    stick.current = el.scrollTop < seen.current.scrollTop ? nearBottom : stick.current || nearBottom;
  };

  /** Undoes any layout shift under the remembered rows, keeping whatever scrolling the user did since. */
  const restore = useCallback((el: HTMLElement) => {
    const a = anchor.current;
    const kept = a?.rows.find(({ row }) => row.isConnected && inFlow(row));
    if (!a || !kept) return;
    const want = kept.offset - (el.scrollTop - a.scrollTop);
    const now = kept.row.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const shift = now - want;
    if (Math.abs(shift) >= 1) el.scrollTop += shift;
  }, []);

  /** Following the bottom: there is no row to hold, so the anchor is dropped rather than looked up. */
  const follow = (el: HTMLElement) => {
    anchor.current = null;
    see(el);
  };

  /** Puts the view back where the reader expects it after content or size changed. */
  const settle = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    noticeUserScroll(el);
    if (stick.current) {
      el.scrollTop = el.scrollHeight;
      follow(el);
      return;
    }
    restore(el);
    remember();
  }, [remember, restore]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_SLACK;
    // Moving down (a smooth "Jump to latest", or our own anchor correction) never unsticks.
    stick.current = el.scrollTop < seen.current.scrollTop ? nearBottom : stick.current || nearBottom;
    if (stick.current) {
      setShowJump(false);
      follow(el);
      return;
    }
    // Layout may have shifted since the last look (an image decoded) with the resize callback
    // still to come; correct it before re-reading the anchor, or the shift becomes the new normal.
    restore(el);
    remember();
  }, [remember, restore]);

  // A page that failed puts its notice where the older messages would have gone. Holding the rows
  // in place would scroll that notice, and the control above it, off the top. So while the notice
  // is on screen the new layout is taken as it is, and keyboard focus on the control moves to the
  // notice's own retry. Declared before the effect below so it runs first in the same commit.
  const showsNotice = !!notice;
  useLayoutEffect(() => {
    const appeared = showsNotice && !hadNotice.current;
    hadNotice.current = showsNotice;
    const el = ref.current;
    const box = noticeRef.current;
    if (!appeared || !el || !box) return;
    const top = el.getBoundingClientRect().top;
    const at = box.getBoundingClientRect();
    if (at.bottom > top && at.top < top + el.clientHeight) remember();
    if (loadButtonFocused.current && document.activeElement === loadButton.current) {
      box.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    }
  }, [showsNotice, remember]);

  useLayoutEffect(() => {
    settle();
    if (!stick.current) setShowJump(true);
  }, [contentKey, liveMessage, settle]);

  // The last page removes the focused "Load earlier" button; keep keyboard focus at the reading
  // position instead of letting it fall back to the top of the page.
  useLayoutEffect(() => {
    if (hasOlder || !loadButtonFocused.current) return;
    loadButtonFocused.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    // The anchor may be the tail of a row above; give focus to the first row that starts on screen.
    const rows = anchor.current?.rows.filter(({ row }) => row.isConnected) ?? [];
    const row = (rows.find(({ offset }) => offset >= 0) ?? rows[0])?.row;
    if (!(row instanceof HTMLElement)) return;
    // A message's row may wrap it: the message itself (its article) is what a screen reader should land on.
    const target = row.tagName === "ARTICLE" ? row : (row.querySelector<HTMLElement>(":scope > article") ?? row);
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }, [hasOlder]);

  // Images, late layout and a resized window change sizes without a new key.
  useEffect(() => {
    const el = ref.current;
    const column = columnRef.current;
    if (!el || !column || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => settle());
    ro.observe(column);
    ro.observe(el);
    return () => ro.disconnect();
  }, [settle]);

  const loadOlder = () => {
    // Two quick presses can both land before the busy state renders.
    if (loadingOlder || loadRequested.current) return;
    loadRequested.current = true;
    requestAnimationFrame(() => (loadRequested.current = false));
    // The reader is at the top asking for more: hold their place even when everything fits on screen.
    stick.current = false;
    remember();
    onLoadOlder();
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={ref} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]" aria-live="off">
        <div ref={columnRef} className="mx-auto flex w-full max-w-[840px] flex-col gap-5 px-4 py-4 shell:px-6 shell:py-6">
          {header && <div data-scroll-skip="">{header}</div>}
          {hasOlder && (
            <div data-scroll-skip="" className="flex justify-center">
              {/* Not `loading`: that disables the button, and a disabled button drops keyboard focus. */}
              <Button
                ref={loadButton}
                size="sm"
                icon={loadingOlder ? <Spinner /> : undefined}
                aria-busy={loadingOlder || undefined}
                aria-disabled={loadingOlder || undefined}
                onClick={loadOlder}
                onFocus={() => (loadButtonFocused.current = true)}
                onBlur={() => (loadButtonFocused.current = false)}
              >
                Load earlier messages
              </Button>
            </div>
          )}
          {notice && (
            <div ref={noticeRef} data-scroll-skip="">
              {notice}
            </div>
          )}
          {children}
        </div>
      </div>
      {showJump && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Button
            size="sm"
            className="pointer-events-auto"
            icon={<Icon.ChevronDown size={14} />}
            onClick={() => {
              const el = ref.current;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
              stick.current = true;
              // A scroll event still queued from before the click must not read as scrolling away.
              if (el) follow(el);
              setShowJump(false);
            }}
          >
            Jump to latest
          </Button>
        </div>
      )}
    </div>
  );
}
