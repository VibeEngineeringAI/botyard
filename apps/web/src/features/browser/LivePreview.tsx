import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { useMediaQuery } from "../../lib/media.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Icon, Pill } from "../../ui/index.ts";
import { browserApi } from "./api.ts";
import { FrameStreamParser, type DecodedScreenFrame } from "./frameParser.ts";
import { extractOriginHost, stripBidiOptional } from "./originDisplay.ts";
import { screenQueryKey, useScreenSession } from "./useScreenSession.ts";

export interface LivePreviewProps {
  conversationId: string;
  botId: string;
  /** Opens the full browser to watch, or after an explicit takeover succeeds. */
  onOpen: () => void;
}

/** Twice the drawn width, for dense screens. Decoding at this size keeps a full-size bitmap out of memory. */
const THUMBNAIL_PX = 240;
/** Least time between two pictures. A page the browser has just moved to is always drawn at once. */
const PICTURE_GAP_MS = 250;
/** With reduced motion the preview is a still that is renewed now and then. */
const REDUCED_MOTION_GAP_MS = 5_000;
/** The server sends a keepalive every 15s, so this much silence is a dead connection. */
const STALL_MS = 35_000;
const MAX_RETRY_MS = 10_000;
/** The server said no (off, private, too many viewers): ask again, but rarely. */
const REFUSED_RETRY_MS = 30_000;

type StreamStatus = { state: "connecting" | "live" | "reconnecting" } | { state: "refused"; message: string };

/** The page the picture shows. Consent to take control is bound to this, not to where the browser is by now. */
interface ShownPage {
  url?: string | undefined;
  origin?: string | undefined;
  title?: string | undefined;
  targetId?: string | undefined;
}

function withFrame(page: ShownPage, frame: DecodedScreenFrame): ShownPage {
  const moved = frame.origin !== undefined && frame.origin !== page.origin;
  return {
    url: frame.url ?? page.url,
    origin: frame.origin ?? page.origin,
    title: frame.title ?? page.title,
    // A tab id belongs to the origin it came with.
    targetId: frame.targetId ?? (moved ? undefined : page.targetId),
  };
}

const samePage = (a: ShownPage, b: ShownPage) =>
  a.url === b.url && a.origin === b.origin && a.title === b.title && a.targetId === b.targetId;

const subscribeVisibility = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};

/**
 * A strip in the chat with a live thumbnail of the bot's browser and a button to take it over.
 * It only watches: mounting and unmounting never take, renew or return control. It shows nothing
 * without an open page, or once the viewer has control (the thread has its own bar for that).
 */
function subscribeHeight(onChange: () => void) {
  const viewport = window.visualViewport ?? window;
  viewport.addEventListener("resize", onChange);
  return () => viewport.removeEventListener("resize", onChange);
}

const hasPreviewSpace = () => (window.visualViewport?.height ?? window.innerHeight) >= 440;

export function LivePreview(props: LivePreviewProps) {
  // Leave space for the composer in landscape and when the software keyboard opens.
  // The header's Screen button still opens the full view.
  const hasSpace = useSyncExternalStore(subscribeHeight, hasPreviewSpace, () => false);
  if (!hasSpace) return null;
  // A picture must never outlive the browser it came from.
  return <Preview key={`${props.conversationId}:${props.botId}`} {...props} />;
}

function Preview({ conversationId, botId, onOpen }: LivePreviewProps) {
  const { user } = useViewer();
  const client = useQueryClient();
  const session = useScreenSession(conversationId, { botId }).data ?? null;
  const visible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => true);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const gapRef = useRef(PICTURE_GAP_MS);
  gapRef.current = reducedMotion ? REDUCED_MOTION_GAP_MS : PICTURE_GAP_MS;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<StreamStatus>({ state: "connecting" });
  const [page, setPage] = useState<ShownPage | null>(null);
  const [hasPicture, setHasPicture] = useState(false);
  const [taking, setTaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const controller = session?.mode === "human-control" ? session.controller : undefined;
  const isController = controller?.userId === user.id;
  const returning = session?.mode === "returning-to-bot";
  const isPrivate = session?.mode === "human-control" || returning;
  const active = Boolean(session && (session.mode === "bot-active" || isPrivate || session.url));
  const watching = active && !isPrivate && !taking && visible;

  // What was on screen before someone took the browser is not shown while they have it, or after.
  useEffect(() => {
    if (!isPrivate) return;
    setHasPicture(false);
    setPage(null);
    // Also ends a successful take: until the granted session arrives here, the stream must stay closed.
    setTaking(false);
  }, [isPrivate]);

  useEffect(() => {
    if (!watching) return;
    let disposed = false;
    let request = new AbortController();
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let drawTimer: ReturnType<typeof setTimeout> | undefined;

    let latest: ShownPage = {};
    let shown: ShownPage = {};
    let nextPicture: Uint8Array | undefined;
    let drawing = false;
    let drawnAt = -Infinity;

    const show = (next: ShownPage) => {
      if (samePage(shown, next)) return;
      shown = next;
      setPage(next);
    };

    const draw = async () => {
      const jpeg = nextPicture!;
      const pictured = latest;
      nextPicture = undefined;
      drawing = true;
      try {
        const bitmap = await createImageBitmap(new Blob([jpeg as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }), {
          resizeWidth: THUMBNAIL_PX,
          resizeQuality: "medium",
        });
        const canvas = canvasRef.current;
        if (!disposed && canvas) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
          drawnAt = Date.now();
          show(pictured);
          setHasPicture(true);
          setStatus({ state: "live" });
        }
        bitmap.close();
      } catch {
        // One unreadable picture: the previous one stays until the next arrives.
      }
      drawing = false;
      if (disposed) return;
      if (nextPicture) scheduleDraw();
      else show(latest);
    };

    const scheduleDraw = () => {
      if (drawing || !nextPicture) return;
      const moved = latest.origin !== shown.origin || latest.targetId !== shown.targetId;
      clearTimeout(drawTimer);
      drawTimer = setTimeout(() => void draw(), moved ? 0 : Math.max(0, drawnAt + gapRef.current - Date.now()));
    };

    const accept = (frame: DecodedScreenFrame) => {
      latest = withFrame(latest, frame);
      if (frame.jpeg?.byteLength) nextPicture = frame.jpeg;
      // The address never runs ahead of a picture that is still to be drawn.
      if (nextPicture) scheduleDraw();
      else if (!drawing) show(latest);
    };

    const connect = async () => {
      request = new AbortController();
      const current = request;
      const armStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => current.abort(), STALL_MS);
      };
      let retryIn: number | undefined;
      setStatus({ state: attempt > 0 ? "reconnecting" : "connecting" });
      armStall();
      try {
        const res = await browserApi.openStream(conversationId, current.signal, botId);
        if (disposed) {
          void res.body?.cancel().catch(() => {});
          return;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
          if (disposed) return;
          setStatus({ state: "refused", message: body?.error?.message ?? "The live picture isn't available right now." });
          retryIn = REFUSED_RETRY_MS;
        } else if (res.body) {
          const parser = new FrameStreamParser();
          const reader = res.body.getReader();
          current.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true });
          let pictured = false;
          for (;;) {
            const { done, value } = await reader.read();
            if (done || disposed) break;
            for (const frame of parser.push(value)) {
              if (frame.jpeg?.byteLength) {
                pictured = true;
                attempt = 0;
              }
              accept(frame);
            }
            // Keepalives alone must not keep a browser that never draws "connecting" for ever.
            if (pictured) armStall();
          }
        }
      } catch {
        // Dropped, stalled or unreadable: all are retried below, and the strip says so.
      } finally {
        clearTimeout(stallTimer);
        // Frees the connection when reading stopped for any other reason, such as a bad frame.
        current.abort();
      }
      if (disposed) return;
      attempt++;
      if (retryIn === undefined) {
        setStatus({ state: "reconnecting" });
        retryIn = Math.min(MAX_RETRY_MS, 1000 * 2 ** Math.min(attempt - 1, 4));
      }
      retryTimer = setTimeout(() => void connect(), retryIn);
    };

    void connect();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      clearTimeout(stallTimer);
      clearTimeout(drawTimer);
      request.abort();
    };
  }, [botId, conversationId, watching]);

  if (!active || isController) return null;

  const origin = page?.origin ?? session?.origin;
  const targetId = page ? page.targetId : session?.targetId;
  const host = isPrivate ? undefined : extractOriginHost(origin, page?.url ?? session?.url);
  const title = stripBidiOptional(page?.title ?? session?.title);

  const takeOver = async () => {
    // Closes this strip's stream before the full view opens its own: the server allows two per sign-in.
    setTaking(true);
    setError(null);
    const queryKey = screenQueryKey(conversationId, botId);
    try {
      const granted = await browserApi.control(conversationId, {
        action: "take",
        private: true,
        ...(origin ? { expectedOrigin: origin } : {}),
        ...(targetId ? { expectedTargetId: targetId } : {}),
        botId,
      });
      // A session read that began before the grant must not land on top of it.
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, granted);
      // Even if the strip has gone by now (the turn it interrupted may have ended): the viewer asked for
      // the browser and has it. Nothing here gives control back; the full view does that.
      onOpen();
    } catch (err) {
      setError(errorMessage(err));
      setTaking(false);
      void client.invalidateQueries({ queryKey });
    }
  };

  const line = returning
    ? "Control is going back to the bot…"
    : controller
      ? `${controller.name} is using the browser privately.`
      : taking
        ? "Taking control…"
        : status.state === "refused"
          ? status.message
          : status.state === "reconnecting"
            ? "Connection lost. Reconnecting…"
            : status.state === "connecting"
              ? "Connecting to the browser…"
              : title || "The bot is using the browser.";
  const live = watching && status.state === "live";

  return (
    <section
      aria-label="Live browser preview"
      className="flex flex-col gap-1.5 border-t border-line bg-surface px-3 py-2 text-[12.5px] shell:mb-2 shell:rounded-panel shell:border"
    >
      <div className="flex items-center gap-3">
        {!isPrivate && <button
          type="button"
          aria-label="Watch browser without taking control"
          disabled={taking}
          onClick={onOpen}
          className="relative grid aspect-[8/5] w-20 shrink-0 cursor-pointer place-items-center overflow-hidden rounded-control border border-line bg-sunken text-subtle hover:border-accent disabled:cursor-default shell:w-28"
        >
          {!hasPicture && <Icon.Monitor size={18} />}
          <canvas
            ref={canvasRef}
            role="img"
            aria-label={host ? `Live picture of ${host}` : "Live picture of the browser"}
            hidden={!hasPicture}
            className={cn("absolute inset-0 size-full object-contain", !hasPicture && "hidden", !live && "opacity-50")}
          />
        </button>}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span dir="ltr" title={host} className="min-w-0 truncate font-mono font-semibold text-ink">
              <bdi dir="ltr">{host ?? "Browser"}</bdi>
            </span>
            {live && <Pill tone="ready" className="shrink-0 text-[11px]">Live</Pill>}
          </div>
          <div className="truncate text-subtle" title={line}>
            <bdi>{line}</bdi>
          </div>
        </div>
        {!isPrivate && (
          <Button size="sm" variant="primary" className="shrink-0" loading={taking} onClick={() => void takeOver()}>
            Take over
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="m-0 text-danger">
          {error}
        </p>
      )}
    </section>
  );
}
