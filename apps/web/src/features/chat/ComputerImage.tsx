import { useEffect, useRef, useState } from "react";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, SafeImage } from "../../ui/index.ts";
import { cachedImage, clearImageCache, fetchImage, imageScope, type ImageResult } from "./imageCache.ts";

/** Forgets every cached chat image (tests, and anything that must start clean). */
export const clearComputerImages = clearImageCache;

/** How far outside the scrolled area an image starts loading, so it is usually ready when it scrolls in. */
const PRELOAD_MARGIN = "400px 0px";
const MAX_HEIGHT = 320;
/** `min-h-24` on the placeholder box. */
const MIN_BOX_HEIGHT = 96;

type View = { status: "waiting" } | { status: "retrying" } | ImageResult;

/**
 * A picture a bot's computer produced, shown inline in a chat. It is
 * downloaded only when it comes near the visible part of the chat, and kept
 * in memory (see imageCache.ts) so coming back to the chat shows it at once.
 */
export function ComputerImage({ conversationId, imageId, alt, width, height }: {
  conversationId: string;
  imageId: string;
  alt: string;
  /** The picture's size, when the tool reported it, so the placeholder takes the space the image will. */
  width?: number;
  height?: number;
}) {
  const { user } = useViewer();
  const scope = imageScope(user.id);
  const key = `${conversationId}/${imageId}`;
  const frame = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View>({ status: "waiting" });
  /**
   * Set by "Try again", so focus is not lost when that button is replaced by
   * the result. Aborted (and focus left alone) as soon as the person does
   * anything else meanwhile; its listeners go with it.
   */
  const restore = useRef<AbortController | null>(null);
  useEffect(() => () => restore.current?.abort(), []);

  useEffect(() => {
    const cached = cachedImage(scope, key);
    if (cached) {
      setView(cached.result);
      return cached.drop;
    }
    if (!near) return setView({ status: "waiting" });
    setView((v) => (v.status === "failed" || v.status === "retrying" ? { status: "retrying" } : { status: "waiting" }));
    let active = true;
    let drop: (() => void) | undefined;
    const path = `/api/conversations/${encodeURIComponent(conversationId)}/images/${encodeURIComponent(imageId)}`;
    void fetchImage(scope, key, path).then((result) => {
      if (!active) return;
      if (result.status !== "ready") return setView(result);
      // Take hold of the cached picture so it is not revoked while shown.
      const held = cachedImage(scope, key);
      drop = held?.drop;
      setView(held?.result ?? { status: "failed" });
    });
    return () => {
      active = false;
      drop?.();
    };
  }, [scope, key, conversationId, imageId, near, attempt]);

  const waiting = view.status === "waiting";
  useEffect(() => {
    if (!waiting || near) return;
    const el = frame.current;
    if (!el || typeof IntersectionObserver === "undefined") return setNear(true);
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((r) => r.isIntersecting)) {
          observer.disconnect();
          setNear(true);
        }
      },
      // The chat scrolls inside its own element, and the margin only applies to the observer's root.
      { root: scrollParent(el), rootMargin: PRELOAD_MARGIN },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [waiting, near]);

  const retrying = view.status === "retrying";

  /** Listens, from the click on, for anything that shows the person has moved on. */
  function watchForMovingOn() {
    restore.current?.abort();
    const watch = new AbortController();
    restore.current = watch;
    const el = frame.current;
    const movedOn = (e: Event) => {
      // Pressing the retry button's own keys again (it is aria-disabled while loading) is not moving on.
      if (e.type === "keydown" && el?.contains(e.target as Node) && ["Enter", " "].includes((e as KeyboardEvent).key)) return;
      if (e.type === "focusin" && el?.contains(e.target as Node)) return;
      watch.abort();
    };
    // Capturing on the document also sees `scroll` from the chat's own scroller (it does not bubble), which
    // covers dragging the scrollbar and screen readers moving through the chat.
    for (const kind of ["wheel", "touchstart", "pointerdown", "keydown", "focusin", "scroll"])
      document.addEventListener(kind, movedOn, { capture: true, passive: true, signal: watch.signal });
  }

  // Runs for every settled result, even one that comes back in the same render as the retry began.
  useEffect(() => {
    const watch = restore.current;
    if (!watch || view.status === "retrying" || view.status === "waiting") return;
    restore.current = null;
    const movedOn = watch.signal.aborted;
    watch.abort();
    const el = frame.current;
    const active = document.activeElement;
    // Only if focus is still here, or went with the replaced button, and the image is in view.
    if (movedOn || !el || (active && active !== document.body && !el.contains(active)) || !inView(el)) return;
    // preventScroll: never move the reader, even if the content shifted since the click.
    (el.querySelector<HTMLElement>("button") ?? el).focus({ preventScroll: true });
  }, [view]);

  const box = "flex min-h-24 w-80 max-w-full flex-col items-start justify-center gap-2 rounded-panel border border-line p-3 text-sm text-subtle";
  // Every state takes the box the image will fill (at most 320px tall), so the chat does not
  // jump when it loads, and off-screen images stay off screen.
  // A minimum width keeps the message and button readable for narrow pictures (the height,
  // which is what moves the chat, still matches); very short pictures get the box's minimum height.
  const size = width && height && width > 0 && height > 0
    ? {
        width: Math.min(width, (MAX_HEIGHT * width) / height),
        aspectRatio: `${width} / ${height}`,
        minWidth: "min(100%, 12rem)",
        maxHeight: Math.max(Math.min(height, MAX_HEIGHT), MIN_BOX_HEIGHT),
      }
    : undefined;
  const label = <span className="sr-only">{alt}: </span>;
  return (
    <div ref={frame} tabIndex={-1} className="flex max-w-full flex-col items-start outline-none">
      {view.status === "ready" ? (
        <SafeImage src={view.url} alt={alt} {...shownSize(width, height)} className="max-h-[320px] max-w-full rounded-panel border border-line" />
      ) : view.status === "waiting" ? (
        <div className={box} style={size} aria-busy="true">
          <p className="m-0">{label}Loading image…</p>
        </div>
      ) : view.status === "gone" ? (
        <div className={box} style={size}>
          <p className="m-0">{label}This image is no longer available.</p>
        </div>
      ) : (
        <div className={box} style={size} aria-busy={retrying}>
          <p className="m-0">{label}{retrying ? "Loading image…" : "This image could not be loaded right now."}</p>
          {/* aria-disabled rather than disabled while retrying, so the button keeps focus. */}
          <Button size="sm" aria-label={`Try again to load ${alt}`} aria-disabled={retrying}
            onClick={() => {
              if (retrying) return;
              watchForMovingOn();
              setAttempt((n) => n + 1);
            }}>
            Try again
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * The size the picture is shown at (no taller than 320px), for the image's width and height
 * attributes: the space is kept before it decodes, and a narrower chat still scales it down
 * evenly. Its full size would let the height limit squash a tall picture.
 */
function shownSize(width: number | undefined, height: number | undefined): { width?: number; height?: number } {
  if (!width || !height || width <= 0 || height <= 0) return {};
  const scale = Math.min(1, MAX_HEIGHT / height);
  return { width: width * scale, height: height * scale };
}

/** Whether any of the element shows in its scroller (or the window). True when there is no layout to tell. */
function inView(el: Element): boolean {
  const box = el.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) return true;
  const parent = scrollParent(el);
  const area = parent ? parent.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  return box.bottom > area.top && box.top < area.bottom;
}

function scrollParent(el: Element): Element | null {
  for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}
