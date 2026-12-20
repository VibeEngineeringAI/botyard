import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChatMessage } from "./types.ts";
import { Button, Icon } from "../../ui/index.ts";

/**
 * The scrolling message column. Sticks to the bottom while the user is at the
 * bottom; once they scroll up it stays put and offers "Jump to latest".
 * Loading older messages keeps the visible message in place.
 */
/** Whether the browser keeps the reader's place itself when content above them changes size (not Safari). */
function nativeScrollAnchoring(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("overflow-anchor", "auto");
}

export function ThreadScroller({
  children,
  contentKey,
  liveMessage,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  header,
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
}) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const prevHeight = useRef<number | null>(null);
  /**
   * Safari has no CSS scroll anchoring, so content growing above the reader
   * (a late image) pushes what they are reading down. There we keep a row in
   * place by hand: the first row that starts inside the view (else the one
   * across its top edge), with its distance from the scroller's top. Browsers
   * that anchor natively are left alone; doing both would undo theirs.
   */
  const anchor = useRef<{ row: Element; top: number } | null>(null);

  const rememberAnchor = useCallback(() => {
    const el = ref.current;
    const rows = el?.firstElementChild?.children;
    anchor.current = null;
    if (!el || !rows || nativeScrollAnchoring()) return;
    const top = el.getBoundingClientRect().top;
    let across: Element | null = null;
    for (const row of rows) {
      const box = row.getBoundingClientRect();
      if (box.top >= top) {
        anchor.current = { row, top: box.top - top };
        return;
      }
      if (box.bottom > top) across ??= row;
    }
    if (across) anchor.current = { row: across, top: across.getBoundingClientRect().top - top };
  }, []);

  const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    stick.current = atBottom(el);
    if (stick.current) setShowJump(false);
    rememberAnchor();
  }, [rememberAnchor]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (prevHeight.current !== null) {
      // Older messages were prepended: keep the same content under the viewport.
      el.scrollTop += el.scrollHeight - prevHeight.current;
      prevHeight.current = null;
      rememberAnchor();
      return;
    }
    if (stick.current) el.scrollTop = el.scrollHeight;
    // Not re-anchored here: a late image may already have grown in this frame, and its
    // ResizeObserver callback (which runs after this) needs the anchor from before.
    else setShowJump(true);
  }, [contentKey, liveMessage, rememberAnchor]);

  // Images and late layout can grow the content without a new key.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const inner = el.firstElementChild;
    if (!inner) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      else {
        const a = anchor.current;
        if (a?.row.isConnected) {
          const moved = a.row.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top;
          el.scrollTop += moved;
          // "Load earlier messages" restores by the height added since the click; this growth is already accounted for.
          if (prevHeight.current !== null) prevHeight.current += moved;
        }
      }
      rememberAnchor();
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [rememberAnchor]);

  const loadOlder = () => {
    if (ref.current) prevHeight.current = ref.current.scrollHeight;
    onLoadOlder();
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={ref} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain" aria-live="off">
        <div className="mx-auto flex w-full max-w-[840px] flex-col gap-5 px-4 py-4 shell:px-6 shell:py-6">
          {header}
          {hasOlder && (
            <div className="flex justify-center">
              <Button size="sm" loading={loadingOlder} onClick={loadOlder}>
                Load earlier messages
              </Button>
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
