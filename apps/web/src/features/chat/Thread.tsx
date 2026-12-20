import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChatMessage } from "./types.ts";
import { Button, Icon } from "../../ui/index.ts";

/**
 * The scrolling message column. Sticks to the bottom while the user is at the
 * bottom; once they scroll up it stays put and offers "Jump to latest".
 * Loading older messages keeps the visible message in place.
 */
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

  const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    stick.current = atBottom(el);
    if (stick.current) setShowJump(false);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (prevHeight.current !== null) {
      // Older messages were prepended: keep the same content under the viewport.
      el.scrollTop += el.scrollHeight - prevHeight.current;
      prevHeight.current = null;
      return;
    }
    if (stick.current) el.scrollTop = el.scrollHeight;
    else setShowJump(true);
  }, [contentKey, liveMessage]);

  // A load that failed prepended nothing: forget the height so a later change does not scroll by it.
  useEffect(() => {
    if (!loadingOlder) prevHeight.current = null;
  }, [loadingOlder]);

  // Images and late layout can grow the content without a new key.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const inner = el.firstElementChild;
    if (!inner) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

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
