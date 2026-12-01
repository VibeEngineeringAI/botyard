import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BrowserInputEvent, ScreenSession } from "@botyard/core";
import { errorMessage } from "../../lib/api.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Checkbox, Icon, Input, Pill, Spinner, useToast } from "../../ui/index.ts";
import { browserApi, type HandbackDisclosureView } from "./api.ts";
import { FrameStreamParser, InputBatcher, type DecodedScreenFrame } from "./frameParser.ts";
import { extractOriginHost, stripBidi, stripBidiOptional } from "./originDisplay.ts";
import { screenQueryKey, useScreenSession } from "./useScreenSession.ts";

export interface ScreenViewProps {
  conversationId: string;
  botId?: string;
  botName?: string;
  canTakeControl: boolean;
  /** Optional consent binding from a TakeoverCard click. */
  pendingConsent?: { expectedOrigin?: string; expectedTargetId?: string; autoTake?: boolean };
  onClearConsent?: () => void;
}

type StreamState = "idle" | "connecting" | "live" | "off" | "private" | "reconnecting" | "error";

const TOOLBAR_CHORDS: Array<{ label: string; code: string; key: string; mods: number }> = [
  { label: "Ctrl+L", code: "KeyL", key: "l", mods: 2 },
  { label: "Ctrl+T", code: "KeyT", key: "t", mods: 2 },
  { label: "Ctrl+A", code: "KeyA", key: "a", mods: 2 },
  { label: "Tab", code: "Tab", key: "Tab", mods: 0 },
  { label: "Esc", code: "Escape", key: "Escape", mods: 0 },
];

function keyModifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

export function ScreenView({
  conversationId,
  botId,
  botName = "the bot",
  canTakeControl,
  pendingConsent,
  onClearConsent,
}: ScreenViewProps) {
  const { user } = useViewer();
  const toast = useToast();
  const client = useQueryClient();
  const sessionQuery = useScreenSession(conversationId, { botId });
  const session = sessionQuery.data ?? null;

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const softInputRef = useRef<HTMLTextAreaElement>(null);
  const fallbackUrlRef = useRef<string | null>(null);
  const decodingRef = useRef(false);
  const mountedRef = useRef(true);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<StreamState>("connecting");
  const [streamMessage, setStreamMessage] = useState<string>("");
  const [liveMeta, setLiveMeta] = useState<{ url?: string; origin?: string; title?: string; w: number; h: number }>({ w: 1280, h: 800 });
  const [busy, setBusy] = useState(false);
  const [originConfirmNeeded, setOriginConfirmNeeded] = useState(false);
  const [handbackOpen, setHandbackOpen] = useState(false);
  const [handbackNote, setHandbackNote] = useState("");
  const [continueBot, setContinueBot] = useState(true);
  const [lastDisclosure, setLastDisclosure] = useState<HandbackDisclosureView | null>(null);

  const isController = Boolean(session?.mode === "human-control" && session.controller?.userId === user.id);
  const otherController = session?.mode === "human-control" && session.controller && session.controller.userId !== user.id
    ? session.controller
    : null;
  const epochRef = useRef<number>(session?.epoch ?? 0);
  epochRef.current = session?.epoch ?? 0;

  const refreshSession = useCallback(
    (next?: ScreenSession | null) => {
      if (next !== undefined) client.setQueryData(screenQueryKey(conversationId, botId), next);
      else void client.invalidateQueries({ queryKey: screenQueryKey(conversationId, botId) });
    },
    [botId, client, conversationId],
  );

  const updateFallbackUrl = useCallback((next: string | null) => {
    const prev = fallbackUrlRef.current;
    if (prev && prev !== next) URL.revokeObjectURL(prev);
    fallbackUrlRef.current = next;
    setFallbackUrl(next);
  }, []);

  const renderFrame = useCallback((frame: DecodedScreenFrame) => {
    if (frame.url !== undefined || frame.title !== undefined || frame.origin !== undefined) {
      setLiveMeta((prev) => ({
        w: frame.w || prev.w,
        h: frame.h || prev.h,
        url: frame.url ?? prev.url,
        origin: frame.origin ?? prev.origin,
        title: frame.title ?? prev.title,
      }));
    }
    if (!frame.jpeg || frame.jpeg.byteLength === 0) return;
    const canvas = canvasRef.current;
    if (canvas && typeof createImageBitmap === "function") {
      if (decodingRef.current) return;
      decodingRef.current = true;
      const blobBytes = new Uint8Array(frame.jpeg.byteLength);
      blobBytes.set(frame.jpeg);
      const blob = new Blob([blobBytes], { type: "image/jpeg" });
      void createImageBitmap(blob).then((bitmap) => {
        if (!mountedRef.current) {
          bitmap.close();
          return;
        }
        const ctx = canvas.getContext("2d");
        if (ctx) {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          ctx.drawImage(bitmap, 0, 0);
        }
        bitmap.close();
        if (fallbackUrlRef.current) updateFallbackUrl(null);
      }).catch(() => {
        if (!mountedRef.current) return;
        updateFallbackUrl(URL.createObjectURL(blob));
      }).finally(() => {
        decodingRef.current = false;
      });
    } else {
      const blobBytes = new Uint8Array(frame.jpeg.byteLength);
      blobBytes.set(frame.jpeg);
      const blob = new Blob([blobBytes], { type: "image/jpeg" });
      updateFallbackUrl(URL.createObjectURL(blob));
    }
  }, [updateFallbackUrl]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (fallbackUrlRef.current) {
        URL.revokeObjectURL(fallbackUrlRef.current);
        fallbackUrlRef.current = null;
      }
    };
  }, []);

  // Connect to the binary frame stream with automatic reconnect backoff.
  useEffect(() => {
    if (otherController) {
      setStreamState("private");
      setStreamMessage(`${otherController.name} is using the browser privately.`);
      setLiveMeta((prev) => ({ w: prev.w, h: prev.h }));
      return;
    }
    let disposed = false;
    let attempt = 0;
    let controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = async () => {
      if (disposed) return;
      controller = new AbortController();
      setStreamState(attempt === 0 ? "connecting" : "reconnecting");
      const parser = new FrameStreamParser();
      try {
        const res = await browserApi.openStream(conversationId, controller.signal, botId);
        if (!res.ok) {
          let code = "";
          let message = "";
          try {
            const data = (await res.json()) as { error?: { code?: string; message?: string } };
            code = data.error?.code ?? "";
            message = data.error?.message ?? "";
          } catch {
            // ignore
          }
          if (res.status === 403 || code === "private_takeover") {
            setStreamState("private");
            setStreamMessage(message || "Another participant is using the browser privately.");
            return;
          }
          if (res.status === 404 || res.status === 409 || code === "not_running" || code === "computer_disabled") {
            setStreamState("off");
            setStreamMessage(message || "The computer is off.");
            return;
          }
          throw new Error(message || `Stream error (${res.status})`);
        }
        if (!res.body) throw new Error("Empty frame stream.");
        attempt = 0;
        setStreamState("live");
        setStreamMessage("");
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || disposed) break;
          if (value && value.byteLength > 0) {
            for (const frame of parser.push(value)) renderFrame(frame);
          }
        }
      } catch (err) {
        if (disposed || controller.signal.aborted) return;
        setStreamState("reconnecting");
        setStreamMessage(errorMessage(err));
      }
      if (!disposed) {
        attempt++;
        const backoff = Math.min(10_000, 1000 * Math.pow(2, Math.min(attempt - 1, 3)));
        reconnectTimer = setTimeout(() => void connect(), backoff);
      }
    };

    void connect();
    return () => {
      disposed = true;
      clearTimeout(reconnectTimer);
      controller.abort();
    };
  }, [botId, conversationId, isController, otherController, renderFrame, session?.mode]);

  // Input batcher for human takeover (40 ms cadence, move coalescing).
  const batcherRef = useRef<InputBatcher | null>(null);
  useEffect(() => {
    if (!isController) {
      batcherRef.current?.dispose();
      batcherRef.current = null;
      setOriginConfirmNeeded(false);
      return;
    }
    const batcher = new InputBatcher((events) => {
      void browserApi.sendInput(conversationId, { epoch: epochRef.current, events, ...(botId ? { botId } : {}) }).catch((err) => {
        const msg = errorMessage(err);
        if (msg.toLowerCase().includes("origin") || msg.toLowerCase().includes("navigated")) {
          setOriginConfirmNeeded(true);
          toast.error(msg);
        }
        refreshSession();
      });
    }, { intervalMs: 40 });
    batcherRef.current = batcher;
    const hb = setInterval(() => {
      void browserApi.control(conversationId, { action: "heartbeat", ...(botId ? { botId } : {}) }).catch(() => {});
    }, 20_000);
    return () => {
      clearInterval(hb);
      batcher.dispose();
      batcherRef.current = null;
    };
  }, [botId, conversationId, isController, refreshSession, toast]);

  const sendInput = useCallback((ev: BrowserInputEvent) => {
    if (!isController || originConfirmNeeded || handbackOpen) return;
    batcherRef.current?.enqueue(ev);
  }, [handbackOpen, isController, originConfirmNeeded]);

  const handleTakeControl = useCallback(async (consent?: { expectedOrigin?: string; expectedTargetId?: string }) => {
    setBusy(true);
    try {
      const next = await browserApi.control(conversationId, {
        action: "take",
        private: true,
        ...(consent?.expectedOrigin ? { expectedOrigin: consent.expectedOrigin } : {}),
        ...(consent?.expectedTargetId ? { expectedTargetId: consent.expectedTargetId } : {}),
        ...(botId ? { botId } : {}),
      });
      refreshSession(next);
      setOriginConfirmNeeded(false);
      setLastDisclosure(null);
      stageRef.current?.focus();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      onClearConsent?.();
      setBusy(false);
    }
  }, [botId, conversationId, onClearConsent, refreshSession, toast]);

  // Trigger automatic takeover ONCE when opened from a TakeoverCard click (clears consent immediately to prevent retry loops).
  useEffect(() => {
    if (pendingConsent?.autoTake && canTakeControl && !isController && !busy) {
      const consent = { expectedOrigin: pendingConsent.expectedOrigin, expectedTargetId: pendingConsent.expectedTargetId };
      onClearConsent?.();
      void handleTakeControl(consent);
    }
  }, [busy, canTakeControl, handleTakeControl, isController, onClearConsent, pendingConsent]);

  const handleReturnControl = async () => {
    setBusy(true);
    try {
      batcherRef.current?.flush();
      const res = await browserApi.control(conversationId, {
        action: "return",
        note: handbackNote.trim() || undefined,
        continue: continueBot,
        ...(botId ? { botId } : {}),
      });
      refreshSession(res);
      setHandbackOpen(false);
      setHandbackNote("");
      if (res.disclosure) setLastDisclosure(res.disclosure);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const normalizedPos = (clientX: number, clientY: number): { x: number; y: number } => {
    const el = stageRef.current ?? canvasRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (clientY - r.top) / r.height)),
    };
  };

  // Touch handling for mobile / Capacitor: tap = click, two-finger vertical drag = wheel.
  const touchRef = useRef<{ y: number; twoFinger: boolean } | null>(null);
  const hidePrivateMeta = Boolean(otherController) || streamState === "private";
  const currentUrl = hidePrivateMeta ? undefined : (liveMeta.url ?? session?.url);
  const currentTitle = hidePrivateMeta ? undefined : (liveMeta.title ?? session?.title);
  const currentOrigin = hidePrivateMeta ? undefined : (liveMeta.origin ?? session?.origin);
  const safeUrl = stripBidiOptional(currentUrl);
  const safeTitle = stripBidiOptional(currentTitle);
  const safeOrigin = stripBidiOptional(currentOrigin);
  const displayHost = extractOriginHost(safeOrigin, safeUrl);
  const inputActive = isController && !originConfirmNeeded && !handbackOpen;

  return (
    <section aria-label="Live browser screen" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-1.5">
          <Icon.Monitor size={15} className="mt-0.5 shrink-0 text-subtle" />
          <div className="min-w-0 flex-1 font-mono text-[12px] text-ink" title={safeUrl ?? safeOrigin}>
            {displayHost ? (
              <>
                <div dir="ltr" className="break-all font-semibold text-ink">
                  <bdi dir="ltr">{displayHost}</bdi>
                </div>
                {safeOrigin && (
                  <div dir="ltr" className="break-all text-[11px] text-subtle">
                    <bdi dir="ltr">{safeOrigin}</bdi>
                  </div>
                )}
              </>
            ) : (
              <bdi dir="ltr" className="break-all">
                {safeOrigin ?? safeUrl ?? "No page open"}
              </bdi>
            )}
          </div>
        </div>
        <Pill tone={isController ? "accent" : streamState === "live" ? "ready" : "neutral"} className="shrink-0 text-[11px]">
          {isController ? "Private control" : streamState === "live" ? "Live" : streamState === "off" ? "Off" : streamState === "private" ? "Private" : "Connecting"}
        </Pill>
      </div>

      {isController && (
        <div className="flex flex-wrap items-center gap-1" role="toolbar" aria-label="Browser shortcuts">
          {TOOLBAR_CHORDS.map((c) => (
            <Button
              key={c.label}
              size="sm"
              variant="ghost"
              onClick={() => {
                sendInput({ t: "key", code: c.code, key: c.key, down: true, mods: c.mods });
                sendInput({ t: "key", code: c.code, key: c.key, down: false, mods: c.mods });
              }}
            >
              {c.label}
            </Button>
          ))}
          <Button size="sm" variant="ghost" onClick={() => softInputRef.current?.focus()}>
            Keyboard
          </Button>
        </div>
      )}

      <div className="relative overflow-hidden rounded-panel border border-line bg-sunken">
        {streamState === "private" || otherController ? (
          <div role="status" className="flex min-h-[200px] flex-col items-center justify-center gap-2 p-5 text-center text-[13px] text-subtle">
            <Icon.Shield size={20} />
            <p className="m-0 font-medium text-ink">{streamMessage || `${otherController?.name ?? "Someone"} is using the browser privately.`}</p>
            <p className="m-0 text-[12px]">Live frames are hidden from other viewers during human takeover.</p>
          </div>
        ) : streamState === "off" ? (
          <div role="status" className="flex min-h-[200px] flex-col items-center justify-center gap-2 p-5 text-center text-[13px] text-subtle">
            <Icon.Power size={20} />
            <p className="m-0">{streamMessage || "The computer is off."}</p>
          </div>
        ) : (
          <>
            <div
              ref={stageRef}
              tabIndex={isController ? 0 : -1}
              aria-label={isController ? "Interactive browser canvas (press Shift+Escape to release focus)" : "Live browser canvas"}
              className="relative w-full cursor-crosshair select-none outline-none focus:ring-2 focus:ring-accent"
              onContextMenu={(e) => {
                if (inputActive) e.preventDefault();
              }}
              onMouseMove={(e) => {
                if (!inputActive) return;
                const p = normalizedPos(e.clientX, e.clientY);
                sendInput({ t: "move", x: p.x, y: p.y });
              }}
              onMouseDown={(e) => {
                if (!inputActive) return;
                stageRef.current?.focus();
                const p = normalizedPos(e.clientX, e.clientY);
                const b = e.button === 1 ? 1 : e.button === 2 ? 2 : 0;
                sendInput({ t: "down", b, x: p.x, y: p.y });
              }}
              onMouseUp={(e) => {
                if (!inputActive) return;
                const p = normalizedPos(e.clientX, e.clientY);
                const b = e.button === 1 ? 1 : e.button === 2 ? 2 : 0;
                sendInput({ t: "up", b, x: p.x, y: p.y });
              }}
              onWheel={(e) => {
                if (!inputActive) return;
                e.preventDefault();
                const p = normalizedPos(e.clientX, e.clientY);
                sendInput({ t: "wheel", dx: e.deltaX, dy: e.deltaY, x: p.x, y: p.y });
              }}
              onKeyDown={(e) => {
                if (!inputActive) return;
                // Release chord Shift+Escape lets keyboard focus leave the canvas cleanly.
                if (e.key === "Escape" && e.shiftKey) {
                  stageRef.current?.blur();
                  return;
                }
                e.preventDefault();
                sendInput({ t: "key", code: e.code, key: e.key, down: true, mods: keyModifiers(e) });
              }}
              onKeyUp={(e) => {
                if (!inputActive) return;
                e.preventDefault();
                sendInput({ t: "key", code: e.code, key: e.key, down: false, mods: keyModifiers(e) });
              }}
              onPaste={(e) => {
                if (!inputActive) return;
                const text = e.clipboardData.getData("text");
                if (text) {
                  e.preventDefault();
                  sendInput({ t: "text", s: text.slice(0, 2000) });
                }
              }}
              onTouchStart={(e) => {
                if (!inputActive) return;
                if (e.touches.length === 2) {
                  touchRef.current = { y: (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2, twoFinger: true };
                } else if (e.touches.length === 1) {
                  const t = e.touches[0]!;
                  const p = normalizedPos(t.clientX, t.clientY);
                  touchRef.current = { y: t.clientY, twoFinger: false };
                  sendInput({ t: "down", b: 0, x: p.x, y: p.y });
                  sendInput({ t: "up", b: 0, x: p.x, y: p.y });
                }
              }}
              onTouchMove={(e) => {
                if (!inputActive || !touchRef.current?.twoFinger || e.touches.length !== 2) return;
                const midY = (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2;
                const dy = (touchRef.current.y - midY) * 2;
                touchRef.current.y = midY;
                const p = normalizedPos(e.touches[0]!.clientX, midY);
                sendInput({ t: "wheel", dx: 0, dy, x: p.x, y: p.y });
              }}
              onTouchEnd={() => {
                touchRef.current = null;
              }}
            >
              <canvas
                ref={canvasRef}
                width={liveMeta.w}
                height={liveMeta.h}
                className={fallbackUrl ? "hidden" : "block w-full select-none"}
              />
              {fallbackUrl && (
                <img src={fallbackUrl} alt="Live browser view" draggable={false} className="block w-full select-none" />
              )}
            </div>
            {/* Over whatever the last frame was, light or dark: this veil and ink keep the line readable (9:1 at worst). */}
            {(streamState === "connecting" || streamState === "reconnecting") && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-ground/80 text-[12.5px] text-ink">
                <Spinner size={14} className="mr-2" />
                {streamState === "reconnecting" ? "Reconnecting…" : "Connecting to browser…"}
              </div>
            )}
          </>
        )}
      </div>

      {/* Hidden soft-keyboard bridge for touch/mobile devices */}
      <textarea
        ref={softInputRef}
        aria-label="Mobile keyboard input"
        className="sr-only"
        onChange={(e) => {
          const val = e.target.value;
          if (val) {
            sendInput({ t: "text", s: val.slice(0, 2000) });
            e.target.value = "";
          }
        }}
      />

      {canTakeControl && !isController && !otherController && (
        <Button
          variant="primary"
          loading={busy}
          onClick={() => void handleTakeControl({
            ...(currentOrigin ? { expectedOrigin: currentOrigin } : {}),
            ...(session?.targetId ? { expectedTargetId: session.targetId } : {}),
          })}
        >
          Take control
        </Button>
      )}

      {isController && originConfirmNeeded && (
        <div role="alert" className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-3 text-[12.5px]">
          <strong className="font-semibold text-ink">Page navigated to a new origin</strong>
          <p className="m-0 text-subtle">
            Input is paused because the page navigated to <bdi dir="ltr" className="break-all font-mono text-ink">{safeOrigin ?? "another origin"}</bdi>. Verify the address before continuing.
          </p>
          <Button
            size="sm"
            variant="primary"
            loading={busy}
            onClick={() => void handleTakeControl({
              ...(currentOrigin ? { expectedOrigin: currentOrigin } : {}),
              ...(session?.targetId ? { expectedTargetId: session.targetId } : {}),
            })}
          >
            Confirm &amp; continue typing
          </Button>
        </div>
      )}

      {isController && !handbackOpen && (
        <div className="flex flex-col gap-2">
          <p className="m-0 text-[12px] text-subtle">
            Your view is private — other viewers cannot see this stream while you have control.
          </p>
          <Button variant="primary" loading={busy} onClick={() => setHandbackOpen(true)}>
            Give control back
          </Button>
        </div>
      )}

      {isController && handbackOpen && (
        <div role="region" aria-label="Hand back browser control" className="flex flex-col gap-2.5 rounded-panel border border-line bg-surface p-3 text-[12.5px]">
          <strong className="font-semibold text-ink">Confirm handback disclosure</strong>
          <p className="m-0 text-subtle">
            Returning control will share the current page (
            {safeTitle && (
              <>
                <bdi className="break-words font-mono">{safeTitle}</bdi>
                {" — "}
              </>
            )}
            <bdi dir="ltr" className="break-all font-mono">{safeUrl ?? "current tab"}</bdi>
            ) and a redacted screenshot (password, OTP and card inputs masked) with {botName} and its model provider.
          </p>
          <Input
            placeholder="Optional note for the bot (e.g. Signed in)"
            value={handbackNote}
            maxLength={500}
            onChange={(e) => setHandbackNote(e.target.value)}
          />
          <Checkbox checked={continueBot} onChange={(e) => setContinueBot(e.target.checked)} label={`Let ${botName} continue automatically`} />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" loading={busy} onClick={() => void handleReturnControl()}>
              Confirm &amp; give back
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setHandbackOpen(false)}>
              Keep control
            </Button>
          </div>
        </div>
      )}

      {lastDisclosure && (
        <div role="status" className="rounded-panel border border-line bg-sunken p-2.5 text-[12px] text-subtle">
          Handed back on <bdi dir="ltr" className="break-all font-mono text-ink">{stripBidi(lastDisclosure.url ?? lastDisclosure.origin ?? "page")}</bdi>
          {lastDisclosure.redacted ? " (sensitive fields redacted)" : ""}.
        </div>
      )}
    </section>
  );
}
