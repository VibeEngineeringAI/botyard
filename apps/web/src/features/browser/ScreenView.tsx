import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BrowserInputEvent, Computer, ComputerState, ScreenSession } from "@botyard/core";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { subscribeEvents } from "../../lib/events.ts";
import { closeModalDialog, showModalDialog } from "../../lib/modals.ts";
import { onAppWake } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Checkbox, Icon, Input, Pill, Spinner, useToast } from "../../ui/index.ts";
import { browserApi, type HandbackDisclosureView } from "./api.ts";
import { FrameStreamParser, InputBatcher, type DecodedScreenFrame } from "./frameParser.ts";
import { extractOriginHost, stripBidi, stripBidiOptional } from "./originDisplay.ts";
import { SoftKeyboardBridge, type SoftKeyboardBridgeHandle } from "./SoftKeyboardBridge.tsx";
import {
  chunkText,
  clampTransform,
  classifyTwoFingerGesture,
  DIRECT_SCROLL_BOOST,
  fitScreenSize,
  IDENTITY_TRANSFORM,
  moveCursorRelative,
  normalizedSurfacePos,
  panTransform,
  stepZoom,
  zoomAroundPoint,
  type ZoomTransform,
} from "./touchGestures.ts";
import { screenQueryKey, useScreenSession } from "./useScreenSession.ts";

export interface ScreenViewProps {
  conversationId: string;
  botId?: string;
  botName?: string;
  /** Live computer lifecycle state when known by the parent (avoids premature stream attempts while booting/stopped). */
  computerState?: ComputerState;
  canTakeControl: boolean;
  /** Optional consent binding from a TakeoverCard click. */
  pendingConsent?: { expectedOrigin?: string; expectedTargetId?: string; autoTake?: boolean };
  onClearConsent?: () => void;
  /** Opens directly in fullscreen modal mode when mounted. */
  defaultExpanded?: boolean;
  /** Called once `defaultExpanded` has been applied so remounting after switching tabs does not re-expand. */
  onExpandedConsumed?: () => void;
  /** Incrementing this counter requests fullscreen expansion (e.g. mobile TakeoverCard or header chip tap). */
  expandRequestId?: number;
  /** A group chat: giving control back shares less, and everyone in the group sees it. */
  groupChat?: boolean;
}

/** How long a batch of input may wait for the server before the status line says so. */
const SLOW_INPUT_MS = 800;

type StreamState = "idle" | "connecting" | "live" | "off" | "private" | "reconnecting" | "error";
type StreamGate = "connect" | "booting" | "off";
type TouchControlMode = "direct" | "trackpad";

function isComputerRunningState(state: ComputerState | undefined): boolean {
  return state === "ready" || state === "idle" || state === "busy";
}

function computerStreamGate(state: ComputerState | undefined): StreamGate {
  if (state === undefined || isComputerRunningState(state)) return "connect";
  if (state === "booting") return "booting";
  return "off";
}

function computerOffMessage(state: ComputerState | undefined): string {
  if (state === "stopping") return "The computer is stopping.";
  if (state === "failed") return "The computer failed to start.";
  return "The computer is off.";
}

const TOOLBAR_CHORDS: Array<{ label: string; ariaLabel?: string; code: string; key: string; mods: number }> = [
  { label: "Enter", code: "Enter", key: "Enter", mods: 0 },
  { label: "⌫", ariaLabel: "Backspace", code: "Backspace", key: "Backspace", mods: 0 },
  { label: "Tab", code: "Tab", key: "Tab", mods: 0 },
  { label: "Esc", ariaLabel: "Escape", code: "Escape", key: "Escape", mods: 0 },
  { label: "←", ariaLabel: "Arrow Left", code: "ArrowLeft", key: "ArrowLeft", mods: 0 },
  { label: "↑", ariaLabel: "Arrow Up", code: "ArrowUp", key: "ArrowUp", mods: 0 },
  { label: "↓", ariaLabel: "Arrow Down", code: "ArrowDown", key: "ArrowDown", mods: 0 },
  { label: "→", ariaLabel: "Arrow Right", code: "ArrowRight", key: "ArrowRight", mods: 0 },
  { label: "Ctrl+A", code: "KeyA", key: "a", mods: 2 },
];

/** Server sends keepalive frames every 15s (`SCREEN_HEARTBEAT_MS`); 35s silence indicates a stalled socket. */
const STREAM_STALL_MS = 35_000;
const TOUCH_MOVE_SLOP_PX = 8;
const LONG_PRESS_MS = 450;
const TWO_FINGER_TAP_MS = 280;
const TWO_FINGER_TAP_SLOP_PX = 12;
const PINCH_ZOOM_RATIO_THRESHOLD = 0.16;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_SLOP_PX = 28;
const COMPAT_MOUSE_SUPPRESS_MS = 800;

function keyModifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

interface TouchGestureState {
  pointers: Map<number, { x: number; y: number }>;
  twoFingerStarts: Map<number, { x: number; y: number }>;
  phase: "idle" | "pending" | "pan" | "drag" | "cursor" | "two-finger" | "two-finger-scroll" | "pinch" | "longpressed" | "consumed";
  startedInputActive: boolean;
  startedInputGen: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  twoFingerStartTime: number;
  twoFingerStartMidX: number;
  twoFingerStartMidY: number;
  twoFingerMoved: boolean;
  pinchStartDist: number;
  pinchStartScale: number;
  pinchStartTransform: ZoomTransform;
  pinchProvisional: boolean;
  pinchLastMidX: number;
  pinchLastMidY: number;
  longPressTimer?: ReturnType<typeof setTimeout>;
  remoteButtonDown: boolean;
  lastRemotePos: { x: number; y: number };
  lastWatchTap?: { x: number; y: number; at: number };
}

function createTouchState(): TouchGestureState {
  return {
    pointers: new Map(),
    twoFingerStarts: new Map(),
    phase: "idle",
    startedInputActive: false,
    startedInputGen: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    twoFingerStartTime: 0,
    twoFingerStartMidX: 0,
    twoFingerStartMidY: 0,
    twoFingerMoved: false,
    pinchStartDist: 1,
    pinchStartScale: 1,
    pinchStartTransform: IDENTITY_TRANSFORM,
    pinchProvisional: false,
    pinchLastMidX: 0,
    pinchLastMidY: 0,
    remoteButtonDown: false,
    lastRemotePos: { x: 0.5, y: 0.5 },
  };
}

type ControlStatus = { tone: "ready" | "busy" | "neutral"; text: string };

/** The one line under the address that says who has the browser and whether your input will reach it. */
function controlStatusLine(s: {
  botName: string;
  isController: boolean;
  otherControllerName: string | null;
  mode: ScreenSession["mode"] | undefined;
  streamState: StreamState;
  wakeRevalidating: boolean;
  originConfirmNeeded: boolean;
  handbackOpen: boolean;
  navPending: boolean;
  textSending: boolean;
  inputSlow: boolean;
}): ControlStatus | null {
  if (!s.isController) {
    if (s.otherControllerName) return { tone: "neutral", text: `${s.otherControllerName} has control.` };
    if (s.mode === "returning-to-bot") return { tone: "neutral", text: `Giving control back to ${s.botName}…` };
    if (s.mode === "bot-active") return { tone: "neutral", text: `${s.botName} is using the browser.` };
    return null;
  }
  if (s.streamState === "connecting") return { tone: "busy", text: "Connecting. Input starts once the picture appears." };
  if (s.streamState === "reconnecting") {
    // The server hands control back after a minute with neither a stream nor a heartbeat from you.
    return { tone: "busy", text: `Connection lost. Input is paused until the picture is back. If it stays down, control may go back to ${s.botName}.` };
  }
  if (s.streamState !== "live") return { tone: "busy", text: "The browser isn't available, so input is paused." };
  if (s.wakeRevalidating) return { tone: "busy", text: "Checking you still have control…" };
  if (s.originConfirmNeeded) return { tone: "busy", text: "Input is paused until you confirm the new address." };
  if (s.handbackOpen) return { tone: "neutral", text: "Input is paused while you review what will be shared." };
  if (s.navPending) return { tone: "busy", text: "Waiting for the page to load…" };
  if (s.textSending) return { tone: "busy", text: "Sending text…" };
  if (s.inputSlow) return { tone: "busy", text: "Slow connection: your last input has not reached the browser yet." };
  return { tone: "ready", text: "You have control. Input is ready." };
}

export function ScreenView({
  conversationId,
  botId,
  botName = "the bot",
  computerState,
  canTakeControl,
  pendingConsent,
  onClearConsent,
  defaultExpanded = false,
  onExpandedConsumed,
  expandRequestId,
  groupChat = false,
}: ScreenViewProps) {
  const { user } = useViewer();
  const toast = useToast();
  const client = useQueryClient();
  const titleId = useId();
  const sessionQuery = useScreenSession(conversationId, { botId });
  const session = sessionQuery.data ?? null;

  // Fallback when `computerState` prop is omitted: observe the existing `qk.computers.list` cache read-only.
  const [cachedComputerState, setCachedComputerState] = useState<ComputerState | undefined>(() =>
    computerState === undefined && botId
      ? client.getQueryData<{ items: Computer[] }>(qk.computers.list)?.items.find((c) => c.botId === botId)?.state
      : undefined,
  );
  useEffect(() => {
    if (computerState !== undefined || !botId) {
      setCachedComputerState(undefined);
      return;
    }
    const read = () => {
      const next = client.getQueryData<{ items: Computer[] }>(qk.computers.list)?.items.find((c) => c.botId === botId)?.state;
      setCachedComputerState((prev) => (prev === next ? prev : next));
    };
    read();
    return client.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === qk.computers.list[0] && event.query.queryKey[1] === qk.computers.list[1]) {
        read();
      }
    });
  }, [botId, client, computerState]);

  const effectiveComputerState = computerState ?? cachedComputerState;
  const streamGate = computerStreamGate(effectiveComputerState);
  const computerRunning = isComputerRunningState(effectiveComputerState);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const softInputRef = useRef<SoftKeyboardBridgeHandle>(null);
  const typeInputRef = useRef<HTMLInputElement>(null);
  const fallbackUrlRef = useRef<string | null>(null);
  const decodingRef = useRef(false);
  const pendingJpegRef = useRef<Uint8Array | null>(null);
  /** Frames that arrived while a picture was being drawn, in order; their metadata waits for it. */
  const pendingMetaRef = useRef<DecodedScreenFrame[]>([]);
  const inputInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const inputChainRef = useRef<Promise<void>>(Promise.resolve());
  /** Monotonic generation bumped on consent invalidation, wake, or epoch change to discard already-flushed batches. */
  const inputGenRef = useRef(0);
  const batcherRef = useRef<InputBatcher | null>(null);
  const lastTouchAtRef = useRef(0);
  const touchGestureRef = useRef<TouchGestureState>(createTouchState());
  const heldMouseButtonsRef = useRef<Set<0 | 1 | 2>>(new Set());
  const lastMousePosRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const rippleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const intentionalReturnRef = useRef(false);
  const prevIsControllerRef = useRef(false);
  const lastExpandReqRef = useRef<number | undefined>(expandRequestId);
  const waitingForComputerBootRef = useRef(false);
  const prevStreamGateRef = useRef<StreamGate>(streamGate);
  const streamGateRef = useRef<StreamGate>(streamGate);
  streamGateRef.current = streamGate;
  const effectiveComputerStateRef = useRef<ComputerState | undefined>(effectiveComputerState);
  effectiveComputerStateRef.current = effectiveComputerState;
  const sessionRef = useRef<ScreenSession | null>(session);
  sessionRef.current = session;

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [vpSize, setVpSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<StreamState>(() => (streamGate === "off" ? "off" : "connecting"));
  const streamStateRef = useRef<StreamState>(streamState);
  streamStateRef.current = streamState;
  const setStreamStateSync = useCallback((next: StreamState) => {
    streamStateRef.current = next;
    setStreamState(next);
  }, []);
  const [streamMessage, setStreamMessage] = useState<string>(() => (streamGate === "booting" ? "Starting computer…" : ""));
  const [streamNonce, setStreamNonce] = useState(0);
  const [pageVisible, setPageVisible] = useState(() => (typeof document === "undefined" ? true : document.visibilityState !== "hidden"));
  const [liveMeta, setLiveMeta] = useState<{ url?: string; origin?: string; title?: string; targetId?: string; w: number; h: number }>({ w: 1280, h: 800 });
  const [busy, setBusy] = useState(false);
  const [originConfirmNeeded, setOriginConfirmNeeded] = useState(false);
  const [handbackOpen, setHandbackOpen] = useState(false);
  const [handbackNote, setHandbackNote] = useState("");
  const [continueBot, setContinueBot] = useState(true);
  const [lastDisclosure, setLastDisclosure] = useState<HandbackDisclosureView | null>(null);
  const [controlLostNotice, setControlLostNotice] = useState<string | null>(null);
  const [zoom, setZoomState] = useState<ZoomTransform>(IDENTITY_TRANSFORM);
  /**
   * The transform as it is now. A pinch or pan moves it on every pointer move and draws it straight
   * onto the stage once per frame (`previewZoom`); React's `zoom` (the % label, the buttons) catches
   * up when the fingers lift (`commitZoom`), so a gesture does not re-render the whole view per move.
   */
  const zoomRef = useRef<ZoomTransform>(IDENTITY_TRANSFORM);
  const zoomFrame = useRef<number | undefined>(undefined);
  const setZoom = useCallback((next: ZoomTransform | ((cur: ZoomTransform) => ZoomTransform)) => {
    const value = typeof next === "function" ? next(zoomRef.current) : next;
    if (zoomFrame.current !== undefined) cancelAnimationFrame(zoomFrame.current);
    zoomFrame.current = undefined;
    zoomRef.current = value;
    setZoomState(value);
  }, []);
  const [tapRipple, setTapRipple] = useState<{ x: number; y: number; right?: boolean; id: number } | null>(null);
  const [touchMode, setTouchMode] = useState<TouchControlMode>("direct");
  const [dragMode, setDragMode] = useState(false);
  const [rightClickNext, setRightClickNext] = useState(false);
  const [typeBarOpen, setTypeBarOpen] = useState(false);
  const [typeText, setTypeText] = useState("");
  const [typeMasked, setTypeMasked] = useState(false);
  const [typeOtp, setTypeOtp] = useState(false);
  const [wakeRevalidating, setWakeRevalidating] = useState(false);
  const [navPending, setNavPending] = useState(false);
  const navPendingRef = useRef(false);
  navPendingRef.current = navPending;
  /** Paste or typed text is on its way and the server has not accepted it yet. */
  const [textSending, setTextSending] = useState(false);
  /** A batch of pointer or key input has waited longer than `SLOW_INPUT_MS` for the server. */
  const [inputSlow, setInputSlow] = useState(false);

  const isController = Boolean(session?.mode === "human-control" && session.controller?.userId === user.id);
  const otherController = session?.mode === "human-control" && session.controller && session.controller.userId !== user.id
    ? session.controller
    : null;
  const epochRef = useRef<number>(session?.epoch ?? 0);
  epochRef.current = session?.epoch ?? 0;
  const isControllerRef = useRef(isController);
  isControllerRef.current = isController;
  const touchModeRef = useRef<TouchControlMode>(touchMode);
  touchModeRef.current = touchMode;
  /**
   * Where the remote pointer is. Only Trackpad mode draws it, and it moves with every pointer move:
   * it is drawn straight onto its element once per frame rather than through a re-render.
   */
  const cursorPosRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const cursorRef = useRef<HTMLSpanElement>(null);
  const cursorFrame = useRef<number | undefined>(undefined);
  const dragModeRef = useRef(dragMode);
  dragModeRef.current = dragMode;
  const rightClickNextRef = useRef(rightClickNext);
  rightClickNextRef.current = rightClickNext;
  const liveMetaRef = useRef(liveMeta);
  liveMetaRef.current = liveMeta;

  // Notify parent once `defaultExpanded` has been consumed so tab switching won't unexpectedly re-expand.
  const consumedDefaultExpandRef = useRef(false);
  useEffect(() => {
    if (defaultExpanded && !consumedDefaultExpandRef.current) {
      consumedDefaultExpandRef.current = true;
      onExpandedConsumed?.();
    }
  }, [defaultExpanded, onExpandedConsumed]);

  // Respond to external expand requests (e.g. tapping TakeoverCard or header live chip on mobile).
  useEffect(() => {
    if (expandRequestId !== undefined && expandRequestId !== lastExpandReqRef.current) {
      lastExpandReqRef.current = expandRequestId;
      setExpanded(true);
    }
  }, [expandRequestId]);

  // Single-<dialog> promotion (MediaViewer pattern): toggling Expanded never remounts canvas or stream.
  // When mounted inside a parent <dialog> (Drawer) that opens in the same commit's passive useEffect,
  // defer child promotion by a microtask so the Drawer enters the top layer first and Expanded lands on top.
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    let cancelled = false;
    if (!expanded) {
      if (el.open) closeModalDialog(el);
      el.setAttribute("open", "");
      return;
    }
    const promote = () => {
      if (cancelled || !el.isConnected) return;
      if (el.open) closeModalDialog(el);
      showModalDialog(el);
    };
    const parentDialog = el.parentElement?.closest("dialog");
    if (parentDialog && !parentDialog.open) {
      queueMicrotask(promote);
    } else {
      promote();
    }
    return () => {
      cancelled = true;
    };
  }, [expanded]);

  useLayoutEffect(() => {
    const el = dialogRef.current;
    return () => {
      if (el?.open) closeModalDialog(el);
    };
  }, []);

  // Observe viewport size so Expanded mode sizes the stage to the exact aspect-fitted box and re-clamps zoom on rotation/keyboard resize.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const measure = () => {
      const w = vp.clientWidth;
      const h = vp.clientHeight;
      setVpSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [expanded]);

  // Reset zoom when toggling between inline and expanded layouts so viewport clamping stays accurate.
  useEffect(() => {
    setZoom(IDENTITY_TRANSFORM);
  }, [expanded]);

  // Re-clamp zoom transform whenever the viewport or remote aspect ratio changes (e.g. rotation or iOS keyboard).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || zoomRef.current.scale <= 1.001) return;
    const rect = stage.getBoundingClientRect();
    const baseW = rect.width / zoomRef.current.scale;
    const baseH = rect.height / zoomRef.current.scale;
    if (baseW > 0 && baseH > 0) {
      setZoom((cur) => clampTransform(cur, baseW, baseH));
    }
  }, [vpSize.w, vpSize.h, liveMeta.w, liveMeta.h]);

  // Notify when control drops unexpectedly (e.g. 60s inactivity auto-return while away in a 2FA app).
  useEffect(() => {
    if (prevIsControllerRef.current && !isController) {
      if (!intentionalReturnRef.current) {
        setControlLostNotice(`Control was returned to ${botName}. Tap Take control to resume.`);
      }
      intentionalReturnRef.current = false;
      setDragMode(false);
      setRightClickNext(false);
      setTypeBarOpen(false);
      setTypeText("");
      navPendingRef.current = false;
      setNavPending(false);
    } else if (isController) {
      setControlLostNotice(null);
    }
    prevIsControllerRef.current = isController;
  }, [botName, isController]);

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

  /** Applies the address, title, tab and size that frames carry, oldest first. */
  const applyFrameMeta = useCallback((frames: DecodedScreenFrame[]) => {
    const withMeta = frames.filter((frame) =>
      frame.url !== undefined
      || frame.title !== undefined
      || frame.origin !== undefined
      || frame.targetId !== undefined
      || (frame.w > 0 && frame.h > 0));
    if (withMeta.length === 0) return;
    setLiveMeta((start) => {
      let prev = start;
      for (const frame of withMeta) {
        const originChanged = frame.origin !== undefined && frame.origin !== prev.origin;
        prev = {
          w: frame.w || prev.w,
          h: frame.h || prev.h,
          url: frame.url ?? prev.url,
          origin: frame.origin ?? prev.origin,
          title: frame.title ?? prev.title,
          // Keep targetId paired with its origin: if origin changed without a new targetId, clear stale targetId.
          targetId: frame.targetId !== undefined ? frame.targetId : (originChanged ? undefined : prev.targetId),
        };
      }
      // Every video frame carries these; the same values must not re-render the whole view.
      const same = prev.w === start.w && prev.h === start.h && prev.url === start.url && prev.origin === start.origin
        && prev.title === start.title && prev.targetId === start.targetId;
      return same ? start : prev;
    });
  }, []);

  const renderFrame = useCallback((frame: DecodedScreenFrame) => {
    const hasJpeg = Boolean(frame.jpeg && frame.jpeg.byteLength > 0);
    const canvas = canvasRef.current;
    if (!hasJpeg || !canvas || typeof createImageBitmap !== "function") {
      if (decodingRef.current) {
        // A picture is still being drawn: the address must not move ahead of it.
        pendingMetaRef.current.push(frame);
        return;
      }
      applyFrameMeta([frame]);
      if (hasJpeg) {
        const blob = new Blob([frame.jpeg as Uint8Array<ArrayBuffer>], { type: "image/jpeg" });
        updateFallbackUrl(URL.createObjectURL(blob));
      }
      return;
    }
    if (decodingRef.current) {
      // Keep the newest frame instead of discarding it so the final rendered destination frame is never lost.
      pendingJpegRef.current = frame.jpeg!;
      pendingMetaRef.current.push(frame);
      return;
    }
    // The address, title and tab shown with the stage change only once the frame that carries
    // them is on screen, so the header never names a page the picture does not show yet.
    const decodeAndDraw = (jpegBytes: Uint8Array, meta: DecodedScreenFrame[]) => {
      decodingRef.current = true;
      // The parser slices each frame into a buffer of its own, and Blob copies what it is given.
      const blob = new Blob([jpegBytes as Uint8Array<ArrayBuffer>], { type: "image/jpeg" });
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
        if (!mountedRef.current) return;
        applyFrameMeta(meta);
        const nextJpeg = pendingJpegRef.current;
        const queued = pendingMetaRef.current;
        pendingJpegRef.current = null;
        pendingMetaRef.current = [];
        if (nextJpeg) {
          decodeAndDraw(nextJpeg, queued);
        } else {
          decodingRef.current = false;
          applyFrameMeta(queued);
        }
      });
    };
    decodeAndDraw(frame.jpeg!, [frame]);
  }, [applyFrameMeta, updateFallbackUrl]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (cursorFrame.current !== undefined) cancelAnimationFrame(cursorFrame.current);
      if (zoomFrame.current !== undefined) cancelAnimationFrame(zoomFrame.current);
      clearTimeout(rippleTimerRef.current);
      clearTimeout(touchGestureRef.current.longPressTimer);
      if (fallbackUrlRef.current) {
        URL.revokeObjectURL(fallbackUrlRef.current);
        fallbackUrlRef.current = null;
      }
    };
  }, []);

  // Track visibility (pause passive streams when hidden, send keepalive heartbeat when controlling) and app wake.
  useEffect(() => {
    const onVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      setPageVisible(visible);
      if (!visible && isControllerRef.current) {
        // Best-effort heartbeat right before iOS/Android suspends JS so the 60s inactivity window starts fresh.
        void browserApi
          .control(conversationId, { action: "heartbeat", ...(botId ? { botId } : {}) }, { keepalive: true })
          .catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    const offWake = onAppWake(() => {
      if (!mountedRef.current) return;
      if (isControllerRef.current) {
        setWakeRevalidating(true);
        inputGenRef.current++;
        batcherRef.current?.clear();
        void browserApi
          .control(conversationId, { action: "heartbeat", ...(botId ? { botId } : {}) })
          .then((next) => {
            if (!mountedRef.current) return;
            refreshSession(next);
          })
          .catch(() => {
            if (!mountedRef.current) return;
            refreshSession();
          })
          .finally(() => {
            if (mountedRef.current) setWakeRevalidating(false);
          });
        setStreamNonce((n) => n + 1);
      } else if (document.visibilityState !== "hidden") {
        refreshSession();
        setStreamNonce((n) => n + 1);
      }
    });

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      offWake();
    };
  }, [botId, conversationId, refreshSession]);

  // Pause passive streams while hidden to save mobile battery & data; controllers stay connected.
  const streamPausedWhileHidden = !pageVisible && !isController;
  const otherControllerId = otherController?.userId ?? null;
  const otherControllerName = otherController?.name ?? null;
  // Only re-open the stream on meaningful control-mode transitions, not when `session.mode`
  // simply resolves from `undefined` to a passive watching state (`idle` / `bot-active`).
  const streamControlMode = isController
    ? "controller"
    : otherControllerId
      ? "other"
      : session?.mode === "returning-to-bot"
        ? "returning-to-bot"
        : "watching";

  // Refresh session metadata when a computer finishes booting, and wake from an earlier `off`
  // state if computer state resolves to running after `openStream` had already returned 404/409.
  useEffect(() => {
    const prevGate = prevStreamGateRef.current;
    prevStreamGateRef.current = streamGate;
    if (streamGate === "connect" && (prevGate === "off" || prevGate === "booting")) {
      refreshSession();
      return;
    }
    if (computerRunning && prevGate === "connect" && (streamStateRef.current === "off" || streamStateRef.current === "error")) {
      refreshSession();
      setStreamNonce((n) => n + 1);
    }
  }, [computerRunning, refreshSession, streamGate]);

  // Fallback recovery when `computerState` is unknown (no prop and not yet in `qk.computers.list`):
  // wake out of `off`/`error` when `computer.changed` or `screen.changed` SSE events arrive.
  useEffect(() => {
    return subscribeEvents((event) => {
      if (!mountedRef.current || streamGateRef.current !== "connect") return;
      if (event.type === "computer.changed") {
        const knownComputerId = sessionRef.current?.computerId;
        if (knownComputerId && event.computerId !== knownComputerId) return;
        if (!knownComputerId && botId) {
          const cached = client.getQueryData<{ items: Computer[] }>(qk.computers.list)?.items.find((c) => c.id === event.computerId);
          if (cached && cached.botId !== botId) return;
        }
        if (event.state === "booting") {
          if (streamStateRef.current === "off" || streamStateRef.current === "error") {
            waitingForComputerBootRef.current = true;
            setStreamStateSync("connecting");
            setStreamMessage("Starting computer…");
          }
        } else if (isComputerRunningState(event.state)) {
          if (streamStateRef.current === "off" || streamStateRef.current === "error" || waitingForComputerBootRef.current) {
            waitingForComputerBootRef.current = false;
            refreshSession();
            setStreamNonce((n) => n + 1);
          }
        } else if (waitingForComputerBootRef.current) {
          waitingForComputerBootRef.current = false;
          setStreamStateSync("off");
          setStreamMessage(computerOffMessage(event.state));
        }
      } else if (event.type === "screen.changed" && event.conversationId === conversationId) {
        if (streamStateRef.current === "off" || streamStateRef.current === "error" || waitingForComputerBootRef.current) {
          waitingForComputerBootRef.current = false;
          setStreamNonce((n) => n + 1);
        }
      }
    });
  }, [botId, client, conversationId, refreshSession, setStreamStateSync]);

  // Connect to the binary frame stream with automatic reconnect backoff and stall watchdog.
  useEffect(() => {
    if (otherControllerId) {
      waitingForComputerBootRef.current = false;
      setStreamStateSync("private");
      setStreamMessage(`${otherControllerName ?? "Someone"} is using the browser privately.`);
      setLiveMeta((prev) => ({ w: prev.w, h: prev.h }));
      return;
    }
    if (streamGate === "booting") {
      waitingForComputerBootRef.current = false;
      setStreamStateSync("connecting");
      setStreamMessage("Starting computer…");
      return;
    }
    if (streamGate === "off") {
      waitingForComputerBootRef.current = false;
      setStreamStateSync("off");
      setStreamMessage(computerOffMessage(effectiveComputerStateRef.current));
      return;
    }
    if (streamPausedWhileHidden) {
      return;
    }
    waitingForComputerBootRef.current = false;
    let disposed = false;
    let attempt = 0;
    let controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = async () => {
      if (disposed) return;
      controller = new AbortController();
      let stalled = false;
      const armStallWatchdog = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          stalled = true;
          controller.abort();
        }, STREAM_STALL_MS);
      };
      const isRetry = attempt > 0;
      setStreamStateSync(isRetry ? "reconnecting" : "connecting");
      if (!isRetry) setStreamMessage("");
      const parser = new FrameStreamParser();
      // Arm watchdog BEFORE openStream so a hung HTTP handshake also recovers cleanly.
      armStallWatchdog();
      try {
        const res = await browserApi.openStream(conversationId, controller.signal, botId);
        if (disposed) {
          void res.body?.cancel().catch(() => {});
          return;
        }
        if (controller.signal.aborted) {
          void res.body?.cancel().catch(() => {});
          if (stalled) throw new Error("Connection stalled — reconnecting…");
          return;
        }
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
            setStreamStateSync("private");
            setStreamMessage(message || "Another participant is using the browser privately.");
            return;
          }
          if (res.status === 404 || res.status === 409 || code === "not_running" || code === "computer_disabled") {
            setStreamStateSync("off");
            setStreamMessage(message || "The computer is off.");
            return;
          }
          if (res.status === 422 || code === "insufficient_memory") {
            setStreamStateSync("error");
            setStreamMessage(message || "This computer does not have enough memory to run the browser.");
            return;
          }
          throw new Error(message || `Stream error (${res.status})`);
        }
        if (!res.body) throw new Error("Empty frame stream.");
        // Headers arrived before Chromium may have produced a frame: stay in connecting/reconnecting
        // until the first real pixel frame arrives, and do not let pixel-free heartbeats extend the
        // first-frame startup deadline indefinitely.
        setStreamStateSync(isRetry ? "reconnecting" : "connecting");
        setStreamMessage(isRetry ? "Reconnecting…" : "Starting browser…");
        armStallWatchdog();
        let hasReceivedFrame = false;
        const reader = res.body.getReader();
        const onAbort = () => {
          void reader.cancel().catch(() => {});
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done || disposed) break;
            if (value && value.byteLength > 0) {
              for (const frame of parser.push(value)) {
                if (frame.jpeg && frame.jpeg.byteLength > 0 && !hasReceivedFrame) {
                  hasReceivedFrame = true;
                  attempt = 0;
                  setStreamStateSync("live");
                  setStreamMessage("");
                }
                renderFrame(frame);
              }
              if (hasReceivedFrame) {
                armStallWatchdog();
              }
            }
          }
        } finally {
          controller.signal.removeEventListener("abort", onAbort);
        }
        if (!disposed && stalled) {
          throw new Error("Connection stalled — reconnecting…");
        }
        if (!disposed) {
          setStreamStateSync("reconnecting");
          setStreamMessage("Reconnecting…");
        }
      } catch (err) {
        if (disposed || (controller.signal.aborted && !stalled)) return;
        setStreamStateSync("reconnecting");
        setStreamMessage(stalled ? "Connection stalled — reconnecting…" : errorMessage(err));
      } finally {
        clearTimeout(stallTimer);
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
      clearTimeout(stallTimer);
      controller.abort();
    };
  }, [
    botId,
    conversationId,
    otherControllerId,
    otherControllerName,
    renderFrame,
    setStreamStateSync,
    streamControlMode,
    streamGate,
    streamNonce,
    streamPausedWhileHidden,
  ]);

  // Input batcher for human takeover (40 ms cadence, move/wheel coalescing, max 1 in-flight POST).
  useEffect(() => {
    if (!isController) {
      batcherRef.current?.dispose();
      batcherRef.current = null;
      inputInFlightRef.current = false;
      setOriginConfirmNeeded(false);
      return;
    }
    const batcher = new InputBatcher((events) => {
      const batchEpoch = epochRef.current;
      const batchGen = inputGenRef.current;
      const batchEvents = events;
      inputInFlightRef.current = true;
      // Set only when the batch is late, so batches every 40 ms during a drag cause no re-render.
      let shownSlow = false;
      const slowTimer = setTimeout(() => {
        if (!mountedRef.current) return;
        shownSlow = true;
        setInputSlow(true);
      }, SLOW_INPUT_MS);
      inputChainRef.current = inputChainRef.current
        .catch(() => {})
        .then(async () => {
          if (!mountedRef.current || epochRef.current !== batchEpoch || inputGenRef.current !== batchGen) return;
          try {
            await browserApi.sendInput(conversationId, { epoch: batchEpoch, events: batchEvents, ...(botId ? { botId } : {}) });
          } catch (err) {
            if (!mountedRef.current) return;
            const msg = errorMessage(err);
            const lower = msg.toLowerCase();
            const isConsentInvalidated =
              (err instanceof ApiError && err.code === "consent_invalidated")
              || lower.includes("origin")
              || lower.includes("navigated")
              || lower.includes("tab changed");
            if (isConsentInvalidated) {
              // Invalidate both queued batcher events AND already-flushed batches on inputChainRef
              // so pre-redirect keystrokes can never reach a newly confirmed origin.
              inputGenRef.current++;
              batcherRef.current?.clear();
              setOriginConfirmNeeded(true);
              toast.error(msg);
            }
            refreshSession();
          }
        })
        .finally(() => {
          inputInFlightRef.current = false;
          clearTimeout(slowTimer);
          if (shownSlow && mountedRef.current) setInputSlow(false);
          if (mountedRef.current && batcherRef.current === batcher && batcher.hasPending()) {
            batcher.flush();
          }
        });
    }, { intervalMs: 40, canFlush: () => !inputInFlightRef.current });
    batcherRef.current = batcher;
    const hb = setInterval(() => {
      void browserApi.control(conversationId, { action: "heartbeat", ...(botId ? { botId } : {}) }).catch(() => {});
    }, 20_000);
    return () => {
      clearInterval(hb);
      inputInFlightRef.current = false;
      batcher.dispose();
      batcherRef.current = null;
    };
  }, [botId, conversationId, isController, refreshSession, toast]);

  // Drop unsent queued and flushed-pending events if the control epoch advances.
  useEffect(() => {
    inputGenRef.current++;
    batcherRef.current?.clear();
  }, [session?.epoch]);

  // Input follows the picture: while the stream is down the screen may be out of date, so a click
  // could land on something that has already moved.
  const streamLive = streamState === "live";
  useEffect(() => {
    if (streamLive) return;
    inputGenRef.current++;
    batcherRef.current?.clear();
  }, [streamLive]);

  const inputActive = isController && streamLive && !originConfirmNeeded && !handbackOpen && !wakeRevalidating && !navPending;
  const inputActiveRef = useRef(inputActive);
  inputActiveRef.current = inputActive;

  /** Moves the remote pointer; in Trackpad mode, where it is drawn, its element follows on the next frame. */
  const moveCursor = (p: { x: number; y: number }) => {
    cursorPosRef.current = p;
    if (touchModeRef.current !== "trackpad" || cursorFrame.current !== undefined) return;
    cursorFrame.current = requestAnimationFrame(() => {
      cursorFrame.current = undefined;
      const el = cursorRef.current;
      if (!el) return;
      el.style.left = `${cursorPosRef.current.x * 100}%`;
      el.style.top = `${cursorPosRef.current.y * 100}%`;
    });
  };

  /** Draws a transform a gesture is still changing straight onto the stage, once per frame. */
  const previewZoom = (next: ZoomTransform) => {
    zoomRef.current = next;
    if (zoomFrame.current !== undefined) return;
    zoomFrame.current = requestAnimationFrame(() => {
      zoomFrame.current = undefined;
      const stage = stageRef.current;
      if (!stage) return;
      const z = zoomRef.current;
      // As the render below writes it.
      stage.style.transform = z.scale > 1.01 ? `translate(${z.tx}px, ${z.ty}px) scale(${z.scale})` : "";
    });
  };

  /** Hands the transform a gesture left behind to React, for the zoom level and its buttons. */
  const commitZoom = () => {
    if (zoomRef.current !== zoom) setZoom(zoomRef.current);
  };

  const sendInput = useCallback((ev: BrowserInputEvent) => {
    if (!inputActiveRef.current) return;
    batcherRef.current?.enqueue(ev);
  }, []);

  /**
   * Sends events in their own unbatched request, after any input already queued, and resolves
   * `true` only once the server has accepted them. Resolves `false` (after telling the user) when
   * the request failed, and `false` silently when control changed before it could be sent.
   */
  const sendNow = useCallback((events: BrowserInputEvent[]): Promise<boolean> => {
    batcherRef.current?.flush();
    const sendEpoch = epochRef.current;
    const sendGen = inputGenRef.current;
    let accepted = false;
    const run = inputChainRef.current
      .catch(() => {})
      .then(async () => {
        if (!mountedRef.current || epochRef.current !== sendEpoch || inputGenRef.current !== sendGen) return;
        try {
          await browserApi.sendInput(conversationId, { epoch: sendEpoch, events, ...(botId ? { botId } : {}) });
          accepted = true;
        } catch (err) {
          if (!mountedRef.current) return;
          const msg = errorMessage(err);
          const lower = msg.toLowerCase();
          const isConsentInvalidated =
            (err instanceof ApiError && err.code === "consent_invalidated")
            || lower.includes("origin")
            || lower.includes("navigated")
            || lower.includes("tab changed");
          if (isConsentInvalidated) {
            inputGenRef.current++;
            batcherRef.current?.clear();
            setOriginConfirmNeeded(true);
          }
          toast.error(msg);
          refreshSession();
        }
      });
    inputChainRef.current = run;
    return run.then(() => accepted);
  }, [botId, conversationId, refreshSession, toast]);

  /**
   * Sends Back / Forward / Reload in its own unbatched request and pauses subsequent input until
   * the browser commits the navigation and verifies the destination origin.
   */
  const sendNavigation = useCallback((action: "back" | "forward" | "reload") => {
    if (!inputActiveRef.current || navPendingRef.current) return;
    navPendingRef.current = true;
    setNavPending(true);
    void sendNow([{ t: "nav", action }]).finally(() => {
      navPendingRef.current = false;
      if (mountedRef.current) setNavPending(false);
    });
  }, [sendNow]);

  // Cancel any in-flight touch gesture or held button on control transitions, mode switches, or window blur.
  const releaseStuckInputs = useCallback(() => {
    const g = touchGestureRef.current;
    clearTimeout(g.longPressTimer);
    g.longPressTimer = undefined;
    if (g.remoteButtonDown) {
      g.remoteButtonDown = false;
      batcherRef.current?.enqueue({ t: "up", b: 0, x: g.lastRemotePos.x, y: g.lastRemotePos.y });
    }
    g.pointers.clear();
    g.twoFingerStarts.clear();
    g.phase = "idle";
    g.startedInputActive = false;
    g.lastWatchTap = undefined;
    if (heldMouseButtonsRef.current.size > 0) {
      const pos = lastMousePosRef.current;
      for (const b of heldMouseButtonsRef.current) {
        batcherRef.current?.enqueue({ t: "up", b, x: pos.x, y: pos.y });
      }
      heldMouseButtonsRef.current.clear();
    }
  }, []);

  // Cancel in-flight gestures whenever inputActive transitions in either direction (prevents viewer gestures becoming remote clicks).
  useEffect(() => {
    releaseStuckInputs();
  }, [inputActive, releaseStuckInputs]);

  useEffect(() => {
    const onWindowBlur = () => releaseStuckInputs();
    const onWindowMouseUp = (e: MouseEvent) => {
      if (heldMouseButtonsRef.current.size === 0) return;
      const b: 0 | 1 | 2 = e.button === 1 ? 1 : e.button === 2 ? 2 : 0;
      if (!heldMouseButtonsRef.current.has(b)) return;
      heldMouseButtonsRef.current.delete(b);
      const el = stageRef.current ?? canvasRef.current;
      const pos = el ? normalizedSurfacePos(e.clientX, e.clientY, el.getBoundingClientRect(), true) : lastMousePosRef.current;
      if (pos && inputActiveRef.current) {
        sendInput({ t: "up", b, x: pos.x, y: pos.y });
      }
    };
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("mouseup", onWindowMouseUp);
    return () => {
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("mouseup", onWindowMouseUp);
    };
  }, [releaseStuckInputs, sendInput]);

  // Native non-passive wheel listener so scrolling the remote browser never scrolls the outer drawer/page.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      if (!inputActiveRef.current) return;
      const surface = stageRef.current ?? canvasRef.current;
      if (!surface) return;
      const pos = normalizedSurfacePos(e.clientX, e.clientY, surface.getBoundingClientRect());
      if (!pos) return;
      e.preventDefault();
      sendInput({ t: "wheel", dx: e.deltaX, dy: e.deltaY, x: pos.x, y: pos.y });
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => vp.removeEventListener("wheel", onWheel);
  }, [sendInput]);

  const showRipple = useCallback((x: number, y: number, right = false) => {
    clearTimeout(rippleTimerRef.current);
    setTapRipple({ x, y, right, id: Date.now() });
    rippleTimerRef.current = setTimeout(() => setTapRipple(null), 320);
  }, []);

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
      setControlLostNotice(null);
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
    intentionalReturnRef.current = true;
    try {
      batcherRef.current?.flush();
      await inputChainRef.current.catch(() => {});
      const res = await browserApi.control(conversationId, {
        action: "return",
        note: handbackNote.trim() || undefined,
        continue: continueBot,
        ...(botId ? { botId } : {}),
      });
      refreshSession(res);
      setHandbackOpen(false);
      setHandbackNote("");
      setTypeBarOpen(false);
      setTypeText("");
      navPendingRef.current = false;
      setNavPending(false);
      if (res.disclosure) setLastDisclosure(res.disclosure);
    } catch (err) {
      intentionalReturnRef.current = false;
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const surfacePos = (clientX: number, clientY: number, allowOutside = false): { x: number; y: number } | null => {
    const el = canvasRef.current && !fallbackUrlRef.current ? canvasRef.current : stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    // Fall back to stageRef when canvas has 0x0 layout in test environments.
    const effective = rect.width > 0 && rect.height > 0 ? rect : (stageRef.current?.getBoundingClientRect() ?? rect);
    return normalizedSurfacePos(clientX, clientY, effective, allowOutside);
  };

  /** Returns the stage's unscaled layout dimensions and top-left origin so zoom/pan anchors stay exact even when centered. */
  const stageBaseMetrics = (): { w: number; h: number; originLeft: number; originTop: number } => {
    const stage = stageRef.current;
    const vp = viewportRef.current;
    const cur = zoomRef.current;
    if (stage) {
      const r = stage.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return {
          w: r.width / (cur.scale || 1),
          h: r.height / (cur.scale || 1),
          originLeft: r.left - cur.tx,
          originTop: r.top - cur.ty,
        };
      }
    }
    const vpRect = vp?.getBoundingClientRect();
    return {
      w: vpRect?.width || 320,
      h: vpRect?.height || 200,
      originLeft: vpRect?.left ?? 0,
      originTop: vpRect?.top ?? 0,
    };
  };

  const applyZoomStep = (direction: 1 | -1) => {
    const { w, h } = stageBaseMetrics();
    const nextScale = stepZoom(zoomRef.current.scale, direction);
    setZoom((cur) => zoomAroundPoint(cur, nextScale, w / 2, h / 2, w, h));
  };

  const handlePasteButton = async () => {
    if (!inputActive) return;
    let text = "";
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        text = await navigator.clipboard.readText();
      }
    } catch {
      // Clipboard API denied or unavailable in WebView — fall back to the visible Type & Paste bar.
    }
    if (!text) {
      setTypeBarOpen(true);
      requestAnimationFrame(() => typeInputRef.current?.focus());
      return;
    }
    // Reading the clipboard can take a permission prompt: control may have changed meanwhile.
    if (!inputActiveRef.current) return;
    setTextSending(true);
    try {
      if (await sendNow(chunkText(text, 2000).map((s) => ({ t: "text", s })))) toast.success("Pasted into browser.");
    } finally {
      if (mountedRef.current) setTextSending(false);
    }
  };

  const handleSendTypedText = async (withEnter: boolean) => {
    if (!inputActive || textSending) return;
    const val = typeText;
    const events: BrowserInputEvent[] = val ? chunkText(val, 2000).map((s) => ({ t: "text", s })) : [];
    if (withEnter) {
      events.push(
        { t: "key", code: "Enter", key: "Enter", down: true, mods: 0 },
        { t: "key", code: "Enter", key: "Enter", down: false, mods: 0 },
      );
    }
    if (events.length === 0) return;
    setTextSending(true);
    try {
      // Kept in the box until the browser has it, so a failed send can be retried.
      if (await sendNow(events)) setTypeText((cur) => (cur === val ? "" : cur));
    } finally {
      if (mountedRef.current) setTextSending(false);
    }
  };

  const hidePrivateMeta = Boolean(otherController) || streamState === "private";
  const currentUrl = hidePrivateMeta ? undefined : (liveMeta.url ?? session?.url);
  const currentTitle = hidePrivateMeta ? undefined : (liveMeta.title ?? session?.title);
  const currentOrigin = hidePrivateMeta ? undefined : (liveMeta.origin ?? session?.origin);
  const currentTargetId = hidePrivateMeta ? undefined : (liveMeta.targetId ?? session?.targetId);
  const safeUrl = stripBidiOptional(currentUrl);
  const safeTitle = stripBidiOptional(currentTitle);
  const safeOrigin = stripBidiOptional(currentOrigin);
  const displayHost = extractOriginHost(safeOrigin, safeUrl);
  const zoomed = zoom.scale > 1.01;
  const canInspectScreen = streamState !== "off" && streamState !== "private" && !otherController;
  const fittedBox = expanded ? fitScreenSize(liveMeta.w, liveMeta.h, vpSize.w, vpSize.h) : null;
  const keepKeyboardFocus = {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === "touch") e.preventDefault();
    },
    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
  };
  const canEmitTouchInput = (g: TouchGestureState) =>
    g.startedInputActive && g.startedInputGen === inputGenRef.current && inputActiveRef.current;
  const switchTouchMode = (next: TouchControlMode) => {
    releaseStuckInputs();
    setTouchMode(next);
    if (next === "trackpad") setRightClickNext(false);
  };

  const controlStatus = controlStatusLine({
    botName,
    isController,
    otherControllerName: otherController?.name ?? null,
    mode: session?.mode,
    streamState,
    wakeRevalidating,
    originConfirmNeeded,
    handbackOpen,
    navPending,
    textSending,
    inputSlow,
  });

  const navControls = (
    <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Browser navigation">
      <Button
        size="sm"
        variant="secondary"
        className="shrink-0 touch-target"
        aria-label="Browser back"
        disabled={!inputActive}
        {...keepKeyboardFocus}
        onClick={() => sendNavigation("back")}
      >
        <Icon.Back size={14} />
        Back
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="shrink-0 touch-target"
        aria-label="Browser forward"
        disabled={!inputActive}
        {...keepKeyboardFocus}
        onClick={() => sendNavigation("forward")}
      >
        <Icon.ChevronRight size={14} />
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="shrink-0 touch-target"
        aria-label="Reload page"
        disabled={!inputActive}
        {...keepKeyboardFocus}
        onClick={() => sendNavigation("reload")}
      >
        <Icon.Retry size={14} />
      </Button>
    </div>
  );

  const touchModeControls = (
    <div className="flex shrink-0 items-center gap-1 rounded-control border border-line bg-surface p-0.5" role="group" aria-label="Touch control mode">
      <Button
        size="sm"
        variant={touchMode === "direct" ? "secondary" : "ghost"}
        aria-pressed={touchMode === "direct"}
        className="shrink-0 touch-target"
        {...keepKeyboardFocus}
        onClick={() => switchTouchMode("direct")}
      >
        Touch
      </Button>
      <Button
        size="sm"
        variant={touchMode === "trackpad" ? "secondary" : "ghost"}
        aria-pressed={touchMode === "trackpad"}
        className="shrink-0 touch-target"
        {...keepKeyboardFocus}
        onClick={() => switchTouchMode("trackpad")}
      >
        Trackpad
      </Button>
    </div>
  );

  return (
    <dialog
      ref={dialogRef}
      role={expanded ? "dialog" : "group"}
      aria-labelledby={expanded ? titleId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (expanded) setExpanded(false);
      }}
      className={cn(
        expanded
          ? "fixed inset-0 m-0 flex h-[var(--app-height,100dvh)] max-h-none w-screen max-w-none flex-col border-0 bg-ground p-0 text-ink backdrop:bg-scrim"
          : "static m-0 w-full max-w-none border-0 bg-transparent p-0 text-inherit",
      )}
    >
      <section
        aria-label="Live browser screen"
        className={cn(
          "flex flex-col gap-2",
          expanded
            && "min-h-0 flex-1 px-[max(12px,env(safe-area-inset-left))] pr-[max(12px,env(safe-area-inset-right))] pt-[max(10px,env(safe-area-inset-top))] pb-[max(10px,env(safe-area-inset-bottom))]",
        )}
      >
        {/* Authoritative origin & host header — never truncated or hidden, including in Expanded and landscape. */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-1.5">
            <Icon.Monitor size={15} className="mt-0.5 shrink-0 text-subtle" />
            <div id={titleId} className="min-w-0 flex-1 font-mono text-[12px] text-ink" title={safeUrl ?? safeOrigin}>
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
          <div className="flex shrink-0 items-center gap-1.5">
            <Pill tone={isController ? "accent" : streamState === "live" ? "ready" : "neutral"} className="shrink-0 text-[11px]">
              {isController ? "Private control" : streamState === "live" ? "Live" : streamState === "off" ? "Off" : streamState === "private" ? "Private" : streamState === "error" ? "Unavailable" : "Connecting"}
            </Pill>
            {expanded && isController && !handbackOpen && (
              <Button size="sm" variant="primary" className="touch-target" loading={busy} onClick={() => setHandbackOpen(true)}>
                Give back
              </Button>
            )}
            {(expanded || canInspectScreen) && (
              <Button
                size="sm"
                variant="ghost"
                className="touch-target"
                aria-label={expanded ? "Collapse screen" : "Expand screen"}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? "Done" : "Expand"}
              </Button>
            )}
          </div>
        </div>

        {controlStatus && (
          <div role="status" aria-live="polite" className="flex items-start gap-1.5 text-[11.5px] leading-snug text-subtle">
            <span
              aria-hidden="true"
              className={cn(
                "mt-[5px] size-1.5 shrink-0 rounded-full",
                controlStatus.tone === "ready" ? "bg-ready" : controlStatus.tone === "busy" ? "bg-busy" : "bg-subtle",
              )}
            />
            <span className={controlStatus.tone === "busy" ? "text-ink" : undefined}>{controlStatus.text}</span>
          </div>
        )}

        {/* Browser navigation + Touch/Trackpad switcher: separate row inline; folded into the scrollable bottom toolbar in Expanded to preserve vertical stage room on short/landscape viewports. */}
        {isController && !expanded && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[12px]">
            {navControls}
            {touchModeControls}
          </div>
        )}

        {/* Zoom controls: separate row inline or when watching; folded into toolbar while controlling in Expanded to save vertical room in landscape/keyboard-open. */}
        {canInspectScreen && !(expanded && isController) && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[12px]">
            <div className="flex items-center gap-1" role="group" aria-label="Screen zoom">
              <Button
                size="sm"
                variant="ghost"
                className="touch-target"
                aria-label="Zoom out"
                disabled={!zoomed}
                onClick={() => applyZoomStep(-1)}
              >
                −
              </Button>
              <output aria-label="Screen zoom level" className="min-w-10 text-center font-mono text-[11.5px] text-subtle">
                {Math.round(zoom.scale * 100)}%
              </output>
              <Button
                size="sm"
                variant="ghost"
                className="touch-target"
                aria-label="Zoom in"
                disabled={zoom.scale >= 3.99}
                onClick={() => applyZoomStep(1)}
              >
                +
              </Button>
              {zoomed && (
                <Button size="sm" variant="ghost" className="touch-target" onClick={() => setZoom(IDENTITY_TRANSFORM)}>
                  Fit
                </Button>
              )}
            </div>
            {isController && !expanded && (
              <span className="text-[11.5px] text-subtle">
                {touchMode === "trackpad"
                  ? "Glide to move cursor · tap to click · 2-finger scroll"
                  : "Pinch to zoom · 2-finger tap or hold for right-click"}
              </span>
            )}
          </div>
        )}

        {/* Origin-change confirmation gate (rendered above stage in both inline and Expanded modes). */}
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
                ...(currentTargetId ? { expectedTargetId: currentTargetId } : {}),
              })}
            >
              Confirm &amp; continue typing
            </Button>
          </div>
        )}

        {/* Handback disclosure confirmation (rendered above stage so it is reachable even in Expanded mode). */}
        {isController && handbackOpen && (
          <div role="region" aria-label="Hand back browser control" className="flex flex-col gap-2.5 rounded-panel border border-line bg-surface p-3 text-[12.5px]">
            <strong className="font-semibold text-ink">Give the browser back to {botName}?</strong>
            {/* What the server shares (apps/server/src/modules/chat/index.ts, browser handback): keep the two in step. */}
            <p className="m-0 text-subtle">
              {groupChat
                ? <>Everyone in this group will see a message with the site and page title:</>
                : <>{botName} and its model provider will get:</>}
            </p>
            <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-subtle">
              <li>
                {safeTitle && (
                  <>
                    <bdi className="break-words font-mono text-ink">{safeTitle}</bdi>
                    {" — "}
                  </>
                )}
                <bdi dir="ltr" className="break-all font-mono text-ink">
                  {groupChat ? (safeOrigin ?? "the current site") : (safeUrl ? safeUrl.replace(/[?#].*$/s, "") : "the current page")}
                </bdi>
                {!groupChat && " (without anything after ? or #)"}
              </li>
              {groupChat ? (
                <li>Not the page's text or a screenshot: those stay private in group chats.</li>
              ) : (
                <>
                  <li>The page's text and the list of open tabs.</li>
                  <li>
                    A screenshot with password, verification-code and card fields, the field you're typing in, and embedded
                    pages from other sites covered. If they can't all be covered, no screenshot is sent.
                  </li>
                </>
              )}
              <li>Your note, if you write one.</li>
            </ul>
            {!groupChat && <p className="m-0 text-subtle">Covering is automatic and can miss something unusual: check the page first.</p>}
            <Input
              placeholder="Optional note for the bot (e.g. Signed in)"
              value={handbackNote}
              maxLength={500}
              onChange={(e) => setHandbackNote(e.target.value)}
            />
            <Checkbox checked={continueBot} onChange={(e) => setContinueBot(e.target.checked)} label={`Let ${botName} continue automatically`} />
            <div className="flex gap-2">
              <Button size="sm" variant="primary" className="touch-target" loading={busy} onClick={() => void handleReturnControl()}>
                Confirm &amp; give back
              </Button>
              <Button size="sm" variant="ghost" className="touch-target" disabled={busy} onClick={() => setHandbackOpen(false)}>
                Keep control
              </Button>
            </div>
          </div>
        )}

        {/* Stage viewport */}
        <div
          ref={viewportRef}
          className={cn(
            "relative overflow-hidden overscroll-contain rounded-panel border border-line bg-sunken",
            expanded && "flex min-h-0 flex-1 items-center justify-center",
            (inputActive || zoomed) ? "touch-none" : "touch-pan-y",
          )}
        >
          {streamState === "private" || otherController ? (
            <div role="status" className="flex min-h-[200px] flex-col items-center justify-center gap-2 p-5 text-center text-[13px] text-subtle">
              <Icon.Shield size={20} />
              <p className="m-0 font-medium text-ink">{streamMessage || `${otherController?.name ?? "Someone"} is using the browser privately.`}</p>
              <p className="m-0 text-[12px]">Live frames are hidden from other viewers during human takeover.</p>
            </div>
          ) : streamState === "off" ? (
            <div role="status" className="flex min-h-[200px] flex-col items-center justify-center gap-2 p-5 text-center text-[13px] text-subtle">
              <Icon.Power size={20} />
              <p className="m-0">{streamGate === "off" ? computerOffMessage(effectiveComputerState) : (streamMessage || "The computer is off.")}</p>
            </div>
          ) : streamState === "error" ? (
            <div role="alert" className="flex min-h-[200px] flex-col items-center justify-center gap-2.5 p-5 text-center text-[13px] text-subtle">
              <Icon.Monitor size={20} />
              <p className="m-0 max-w-sm text-ink">{streamMessage || "The browser could not start."}</p>
              <Button size="sm" variant="secondary" onClick={() => setStreamNonce((n) => n + 1)}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              <div
                ref={stageRef}
                tabIndex={isController ? 0 : -1}
                aria-label={isController ? "Interactive browser canvas (press Shift+Escape to release focus)" : "Live browser canvas"}
                style={{
                  ...(fittedBox ? { width: `${fittedBox.width}px`, height: `${fittedBox.height}px` } : undefined),
                  transform: zoomed ? `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})` : undefined,
                  transformOrigin: "0 0",
                }}
                className={cn(
                  "relative shrink-0 select-none [-webkit-touch-callout:none] outline-none focus:ring-2 focus:ring-accent",
                  !fittedBox && "w-full",
                  isController && "cursor-crosshair",
                )}
                onContextMenu={(e) => {
                  if (inputActive) e.preventDefault();
                }}
                onMouseMove={(e) => {
                  if (!inputActive || Date.now() - lastTouchAtRef.current < COMPAT_MOUSE_SUPPRESS_MS) return;
                  const p = surfacePos(e.clientX, e.clientY, heldMouseButtonsRef.current.size > 0);
                  if (!p) return;
                  lastMousePosRef.current = p;
                  moveCursor(p);
                  sendInput({ t: "move", x: p.x, y: p.y });
                }}
                onMouseDown={(e) => {
                  if (!inputActive || Date.now() - lastTouchAtRef.current < COMPAT_MOUSE_SUPPRESS_MS) return;
                  stageRef.current?.focus();
                  const p = surfacePos(e.clientX, e.clientY);
                  if (!p) return;
                  lastMousePosRef.current = p;
                  moveCursor(p);
                  const b: 0 | 1 | 2 = e.button === 1 ? 1 : e.button === 2 ? 2 : 0;
                  heldMouseButtonsRef.current.add(b);
                  sendInput({ t: "down", b, x: p.x, y: p.y });
                }}
                onMouseUp={(e) => {
                  if (!inputActive || Date.now() - lastTouchAtRef.current < COMPAT_MOUSE_SUPPRESS_MS) return;
                  const b: 0 | 1 | 2 = e.button === 1 ? 1 : e.button === 2 ? 2 : 0;
                  const wasHeld = heldMouseButtonsRef.current.delete(b);
                  const p = surfacePos(e.clientX, e.clientY, wasHeld);
                  if (!p) return;
                  lastMousePosRef.current = p;
                  moveCursor(p);
                  sendInput({ t: "up", b, x: p.x, y: p.y });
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
                    for (const chunk of chunkText(text, 2000)) {
                      sendInput({ t: "text", s: chunk });
                    }
                  }
                }}
                onPointerDown={(e) => {
                  if (e.pointerType !== "touch") return;
                  // Prevent default so tapping the canvas doesn't blur SoftKeyboardBridge and close the mobile keyboard.
                  if (inputActiveRef.current) e.preventDefault();
                  lastTouchAtRef.current = Date.now();
                  const g = touchGestureRef.current;
                  try {
                    e.currentTarget.setPointerCapture(e.pointerId);
                  } catch {
                    // Ignore in synthetic test environments.
                  }
                  g.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

                  if (g.pointers.size === 1) {
                    g.phase = "pending";
                    g.startedInputActive = inputActiveRef.current;
                    g.startedInputGen = inputGenRef.current;
                    g.twoFingerStarts.clear();
                    g.startX = e.clientX;
                    g.startY = e.clientY;
                    g.lastX = e.clientX;
                    g.lastY = e.clientY;
                    clearTimeout(g.longPressTimer);
                    if (g.startedInputActive && !dragModeRef.current) {
                      const sx = e.clientX;
                      const sy = e.clientY;
                      g.longPressTimer = setTimeout(() => {
                        if (!canEmitTouchInput(g) || g.phase !== "pending" || g.pointers.size !== 1) return;
                        const pos = touchModeRef.current === "trackpad" ? cursorPosRef.current : surfacePos(sx, sy);
                        if (!pos) return;
                        g.phase = "longpressed";
                        moveCursor(pos);
                        sendInput({ t: "move", x: pos.x, y: pos.y });
                        sendInput({ t: "down", b: 2, x: pos.x, y: pos.y });
                        sendInput({ t: "up", b: 2, x: pos.x, y: pos.y });
                        showRipple(pos.x, pos.y, true);
                        try {
                          navigator.vibrate?.(10);
                        } catch {
                          // Ignore
                        }
                      }, LONG_PRESS_MS);
                    }
                  } else if (g.pointers.size === 2) {
                    clearTimeout(g.longPressTimer);
                    g.longPressTimer = undefined;
                    if (g.remoteButtonDown) {
                      g.remoteButtonDown = false;
                      if (canEmitTouchInput(g)) {
                        sendInput({ t: "up", b: 0, x: g.lastRemotePos.x, y: g.lastRemotePos.y });
                      }
                    }
                    const entries = [...g.pointers.entries()];
                    const a = entries[0]?.[1];
                    const b = entries[1]?.[1];
                    if (a && b) {
                      g.phase = "two-finger";
                      g.twoFingerStarts = new Map(entries.map(([id, pt]) => [id, { x: pt.x, y: pt.y }]));
                      g.twoFingerStartTime = Date.now();
                      g.twoFingerMoved = false;
                      g.pinchStartDist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
                      g.pinchStartScale = zoomRef.current.scale;
                      g.pinchStartTransform = zoomRef.current;
                      g.pinchProvisional = false;
                      const midX = (a.x + b.x) / 2;
                      const midY = (a.y + b.y) / 2;
                      g.twoFingerStartMidX = midX;
                      g.twoFingerStartMidY = midY;
                      g.pinchLastMidX = midX;
                      g.pinchLastMidY = midY;
                    }
                  }
                }}
                onPointerMove={(e) => {
                  if (e.pointerType !== "touch") return;
                  lastTouchAtRef.current = Date.now();
                  const g = touchGestureRef.current;
                  if (!g.pointers.has(e.pointerId)) return;
                  g.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

                  if (g.pointers.size === 2 && (g.phase === "two-finger" || g.phase === "two-finger-scroll" || g.phase === "pinch")) {
                    const entries = [...g.pointers.entries()];
                    const first = entries[0];
                    const second = entries[1];
                    if (first && second) {
                      const [idA, a] = first;
                      const [idB, b] = second;
                      const midX = (a.x + b.x) / 2;
                      const midY = (a.y + b.y) / 2;
                      const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
                      const base = stageBaseMetrics();
                      let dx = midX - g.pinchLastMidX;
                      let dy = midY - g.pinchLastMidY;
                      g.pinchLastMidX = midX;
                      g.pinchLastMidY = midY;
                      const startA = g.twoFingerStarts.get(idA) ?? a;
                      const startB = g.twoFingerStarts.get(idB) ?? b;
                      const lenA = Math.hypot(a.x - startA.x, a.y - startA.y);
                      const lenB = Math.hypot(b.x - startB.x, b.y - startB.y);
                      // Any finger moving past tap slop disqualifies two-finger tap right-click even while classification is undecided.
                      if (lenA >= TWO_FINGER_TAP_SLOP_PX || lenB >= TWO_FINGER_TAP_SLOP_PX) {
                        g.twoFingerMoved = true;
                      }
                      if (g.phase === "two-finger") {
                        const decision = classifyTwoFingerGesture({
                          startA,
                          startB,
                          curA: a,
                          curB: b,
                          allowScroll: canEmitTouchInput(g),
                          tapSlopPx: TWO_FINGER_TAP_SLOP_PX,
                          pinchRatioThreshold: PINCH_ZOOM_RATIO_THRESHOLD,
                        });
                        if (decision === "pinch") {
                          g.twoFingerMoved = true;
                          g.phase = "pinch";
                          g.pinchProvisional = !(lenA >= 4 && lenB >= 4);
                        } else if (decision === "scroll") {
                          g.twoFingerMoved = true;
                          g.phase = "two-finger-scroll";
                          g.pinchProvisional = false;
                          // Apply full midpoint delta accumulated while waiting for both pointers to report.
                          dx = midX - g.twoFingerStartMidX;
                          dy = midY - g.twoFingerStartMidY;
                        }
                      } else if (g.phase === "pinch" && g.pinchProvisional && lenA >= 4 && lenB >= 4) {
                        // A fast parallel swipe can provisionally trigger pinch on finger 1 before finger 2 reports:
                        // re-classify once both fingers report and unwind the provisional zoom back to start.
                        const decision = classifyTwoFingerGesture({
                          startA,
                          startB,
                          curA: a,
                          curB: b,
                          allowScroll: canEmitTouchInput(g),
                          tapSlopPx: TWO_FINGER_TAP_SLOP_PX,
                          pinchRatioThreshold: PINCH_ZOOM_RATIO_THRESHOLD,
                        });
                        if (decision === "scroll") {
                          previewZoom(g.pinchStartTransform);
                          g.phase = "two-finger-scroll";
                          g.pinchProvisional = false;
                          dx = midX - g.twoFingerStartMidX;
                          dy = midY - g.twoFingerStartMidY;
                        } else if (decision === "pinch") {
                          g.pinchProvisional = false;
                        }
                      }
                      if (g.phase === "pinch") {
                        const targetScale = g.pinchStartScale * (dist / g.pinchStartDist);
                        const panned = panTransform(zoomRef.current, dx, dy, base.w, base.h).next;
                        const next = zoomAroundPoint(
                          panned,
                          targetScale,
                          midX - base.originLeft,
                          midY - base.originTop,
                          base.w,
                          base.h,
                        );
                        previewZoom(next);
                      } else if (g.phase === "two-finger-scroll" && canEmitTouchInput(g)) {
                        // Two-finger parallel drag -> smooth remote scroll (panning local zoom first).
                        const { next, spillX, spillY } = panTransform(zoomRef.current, dx, dy, base.w, base.h);
                        if (next.tx !== zoomRef.current.tx || next.ty !== zoomRef.current.ty || next.scale !== zoomRef.current.scale) {
                          previewZoom(next);
                        }
                        if (Math.abs(spillX) > 0.5 || Math.abs(spillY) > 0.5) {
                          const surface = canvasRef.current && !fallbackUrlRef.current ? canvasRef.current : stageRef.current;
                          const sRect = surface?.getBoundingClientRect();
                          const scaleFactor = (sRect && sRect.width > 0 ? liveMetaRef.current.w / sRect.width : 1) * DIRECT_SCROLL_BOOST;
                          const pos = touchModeRef.current === "trackpad"
                            ? cursorPosRef.current
                            : (sRect ? normalizedSurfacePos(midX, midY, sRect, true) : cursorPosRef.current);
                          if (pos) {
                            sendInput({
                              t: "wheel",
                              dx: -spillX * scaleFactor,
                              dy: -spillY * scaleFactor,
                              x: pos.x,
                              y: pos.y,
                            });
                          }
                        }
                      }
                    }
                    return;
                  }

                  if (g.pointers.size !== 1) return;
                  if (g.phase === "consumed") return;
                  const dx = e.clientX - g.lastX;
                  const dy = e.clientY - g.lastY;
                  g.lastX = e.clientX;
                  g.lastY = e.clientY;

                  if (g.phase === "two-finger") {
                    // Measure cumulative movement from the remaining finger's original two-touch landing position.
                    if (Math.hypot(e.clientX - g.startX, e.clientY - g.startY) >= TWO_FINGER_TAP_SLOP_PX) {
                      g.twoFingerMoved = true;
                      g.phase = "consumed";
                    }
                    return;
                  }

                  if (g.phase === "pending" && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) >= TOUCH_MOVE_SLOP_PX) {
                    clearTimeout(g.longPressTimer);
                    g.longPressTimer = undefined;
                    if (canEmitTouchInput(g) && touchModeRef.current === "trackpad") {
                      if (dragModeRef.current) {
                        const pos = cursorPosRef.current;
                        g.phase = "drag";
                        g.remoteButtonDown = true;
                        g.lastRemotePos = pos;
                        sendInput({ t: "move", x: pos.x, y: pos.y });
                        sendInput({ t: "down", b: 0, x: pos.x, y: pos.y });
                      } else {
                        g.phase = "cursor";
                      }
                    } else if (canEmitTouchInput(g) && dragModeRef.current) {
                      const startPos = surfacePos(g.startX, g.startY);
                      if (startPos) {
                        g.phase = "drag";
                        g.remoteButtonDown = true;
                        g.lastRemotePos = startPos;
                        moveCursor(startPos);
                        sendInput({ t: "move", x: startPos.x, y: startPos.y });
                        sendInput({ t: "down", b: 0, x: startPos.x, y: startPos.y });
                      } else {
                        g.phase = "pan";
                      }
                    } else {
                      g.phase = "pan";
                    }
                  }

                  if (g.phase === "cursor" && canEmitTouchInput(g)) {
                    const base = stageBaseMetrics();
                    const scale = zoomRef.current.scale || 1;
                    const nextPos = moveCursorRelative(cursorPosRef.current, dx, dy, base.w * scale, base.h * scale);
                    moveCursor(nextPos);
                    g.lastRemotePos = nextPos;
                    sendInput({ t: "move", x: nextPos.x, y: nextPos.y });
                    return;
                  }

                  if (g.phase === "drag" && canEmitTouchInput(g)) {
                    if (touchModeRef.current === "trackpad") {
                      const base = stageBaseMetrics();
                      const scale = zoomRef.current.scale || 1;
                      const nextPos = moveCursorRelative(cursorPosRef.current, dx, dy, base.w * scale, base.h * scale);
                      moveCursor(nextPos);
                      g.lastRemotePos = nextPos;
                      sendInput({ t: "move", x: nextPos.x, y: nextPos.y });
                    } else {
                      const pos = surfacePos(e.clientX, e.clientY, true);
                      if (pos) {
                        moveCursor(pos);
                        g.lastRemotePos = pos;
                        sendInput({ t: "move", x: pos.x, y: pos.y });
                      }
                    }
                    return;
                  }

                  if (g.phase === "pan") {
                    const base = stageBaseMetrics();
                    const { next, spillX, spillY } = panTransform(
                      zoomRef.current,
                      dx,
                      dy,
                      base.w,
                      base.h,
                    );
                    if (next.tx !== zoomRef.current.tx || next.ty !== zoomRef.current.ty || next.scale !== zoomRef.current.scale) {
                      previewZoom(next);
                    }
                    if (canEmitTouchInput(g) && (Math.abs(spillX) > 0.5 || Math.abs(spillY) > 0.5)) {
                      const surface = stageRef.current ?? canvasRef.current;
                      const sRect = surface?.getBoundingClientRect();
                      const scaleFactor = (sRect && sRect.width > 0 ? liveMetaRef.current.w / sRect.width : 1) * DIRECT_SCROLL_BOOST;
                      const pos = sRect ? normalizedSurfacePos(e.clientX, e.clientY, sRect, true) : null;
                      if (pos) {
                        sendInput({
                          t: "wheel",
                          dx: -spillX * scaleFactor,
                          dy: -spillY * scaleFactor,
                          x: pos.x,
                          y: pos.y,
                        });
                      }
                    }
                  }
                }}
                onPointerUp={(e) => {
                  if (e.pointerType !== "touch") return;
                  commitZoom();
                  lastTouchAtRef.current = Date.now();
                  const g = touchGestureRef.current;
                  clearTimeout(g.longPressTimer);
                  g.longPressTimer = undefined;
                  g.pointers.delete(e.pointerId);

                  if (g.phase === "pending" && g.pointers.size === 0) {
                    if (canEmitTouchInput(g)) {
                      const pos = touchModeRef.current === "trackpad" ? cursorPosRef.current : surfacePos(g.startX, g.startY);
                      if (pos) {
                        const btn: 0 | 2 = rightClickNextRef.current ? 2 : 0;
                        moveCursor(pos);
                        sendInput({ t: "move", x: pos.x, y: pos.y });
                        sendInput({ t: "down", b: btn, x: pos.x, y: pos.y });
                        sendInput({ t: "up", b: btn, x: pos.x, y: pos.y });
                        showRipple(pos.x, pos.y, btn === 2);
                        if (rightClickNextRef.current) setRightClickNext(false);
                      }
                    } else if (!g.startedInputActive && !isControllerRef.current) {
                      // Passive viewer double-tap toggles 1x <-> 2x zoom anchored at the tapped point.
                      const now = Date.now();
                      const prev = g.lastWatchTap;
                      if (prev && now - prev.at <= DOUBLE_TAP_MS && Math.hypot(g.startX - prev.x, g.startY - prev.y) <= DOUBLE_TAP_SLOP_PX) {
                        g.lastWatchTap = undefined;
                        const base = stageBaseMetrics();
                        const nextScale = zoomRef.current.scale > 1.05 ? 1 : 2;
                        const next = zoomAroundPoint(
                          zoomRef.current,
                          nextScale,
                          g.startX - base.originLeft,
                          g.startY - base.originTop,
                          base.w,
                          base.h,
                        );
                        setZoom(next);
                      } else {
                        g.lastWatchTap = { x: g.startX, y: g.startY, at: now };
                      }
                    }
                  } else if (
                    g.phase === "two-finger"
                    && g.pointers.size === 0
                    && !g.twoFingerMoved
                    && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < TWO_FINGER_TAP_SLOP_PX
                    && Date.now() - g.twoFingerStartTime <= TWO_FINGER_TAP_MS
                    && canEmitTouchInput(g)
                  ) {
                    // Quick 2-finger tap emits a right-click without waiting for a long-press.
                    const pos = touchModeRef.current === "trackpad"
                      ? cursorPosRef.current
                      : surfacePos(g.twoFingerStartMidX, g.twoFingerStartMidY);
                    if (pos) {
                      moveCursor(pos);
                      sendInput({ t: "move", x: pos.x, y: pos.y });
                      sendInput({ t: "down", b: 2, x: pos.x, y: pos.y });
                      sendInput({ t: "up", b: 2, x: pos.x, y: pos.y });
                      showRipple(pos.x, pos.y, true);
                      try {
                        navigator.vibrate?.(10);
                      } catch {
                        // Ignore
                      }
                    }
                  } else if (g.phase === "drag" && g.remoteButtonDown) {
                    const pos = touchModeRef.current === "trackpad"
                      ? cursorPosRef.current
                      : (surfacePos(e.clientX, e.clientY, true) ?? g.lastRemotePos);
                    g.remoteButtonDown = false;
                    if (canEmitTouchInput(g)) {
                      sendInput({ t: "up", b: 0, x: pos.x, y: pos.y });
                    }
                  }

                  if (g.pointers.size === 0) {
                    g.phase = "idle";
                    g.twoFingerStarts.clear();
                    g.startedInputActive = false;
                  } else if (g.pointers.size === 1) {
                    const [remainingId, remaining] = [...g.pointers.entries()][0]!;
                    // Keep two-finger tap alive until the second finger lifts; anchor to its original two-touch landing point
                    // so cumulative movement across the first lift cannot bypass tap slop.
                    if (g.phase === "two-finger" && !g.twoFingerMoved && Date.now() - g.twoFingerStartTime <= TWO_FINGER_TAP_MS) {
                      const anchor = g.twoFingerStarts.get(remainingId) ?? remaining;
                      g.startX = anchor.x;
                      g.startY = anchor.y;
                    } else {
                      g.phase = "consumed";
                    }
                    g.lastX = remaining.x;
                    g.lastY = remaining.y;
                  }
                }}
                onPointerCancel={(e) => {
                  if (e.pointerType !== "touch") return;
                  commitZoom();
                  lastTouchAtRef.current = Date.now();
                  releaseStuckInputs();
                }}
              >
                <canvas
                  ref={canvasRef}
                  width={liveMeta.w}
                  height={liveMeta.h}
                  className={cn(
                    fallbackUrl ? "hidden" : "block select-none",
                    fittedBox ? "size-full" : "w-full",
                  )}
                />
                {fallbackUrl && (
                  <img
                    src={fallbackUrl}
                    alt="Live browser view"
                    draggable={false}
                    className={cn(
                      "block select-none",
                      fittedBox ? "size-full" : "w-full",
                    )}
                  />
                )}
                {/* Visible high-contrast remote mouse pointer in Trackpad mode */}
                {inputActive && touchMode === "trackpad" && (
                  <span
                    ref={cursorRef}
                    aria-hidden="true"
                    data-testid="trackpad-cursor"
                    style={{ left: `${cursorPosRef.current.x * 100}%`, top: `${cursorPosRef.current.y * 100}%` }}
                    className="pointer-events-none absolute z-10 -translate-x-[2px] -translate-y-[2px]"
                  >
                    <svg width="22" height="22" viewBox="0 0 24 24" className="drop-shadow-[0_1px_2px_rgba(0,0,0,0.65)]">
                      <path
                        d="M4 3l7.2 17.5 2.4-6.3 6.4-2.4L4 3z"
                        fill={dragMode ? "var(--accent)" : "#14161a"}
                        stroke="#ffffff"
                        strokeWidth="2"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                )}
                {/* Brief visual feedback showing where a touch tap landed on the remote desktop */}
                {tapRipple && (
                  <span
                    key={tapRipple.id}
                    aria-hidden="true"
                    style={{ left: `${tapRipple.x * 100}%`, top: `${tapRipple.y * 100}%` }}
                    className={cn(
                      "pointer-events-none absolute size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 opacity-90",
                      tapRipple.right ? "border-busy bg-busy/20" : "border-accent bg-accent/20",
                    )}
                  />
                )}
              </div>
              {isController && (
                <SoftKeyboardBridge
                  ref={softInputRef}
                  active={inputActive}
                  keepOpen={streamState === "connecting" || streamState === "reconnecting"}
                  onSendInput={sendInput}
                />
              )}
              {/* Over whatever the last frame was, light or dark: this veil and ink keep the line readable (9:1 at worst). */}
              {(streamState === "connecting" || streamState === "reconnecting") && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-ground/80 text-[12.5px] text-ink">
                  <Spinner size={14} className="mr-2" />
                  {streamMessage || (streamState === "reconnecting" ? "Reconnecting…" : "Connecting to browser…")}
                </div>
              )}
            </>
          )}
        </div>

        {/* Inline Type / Paste / OTP bar — intentionally NOT a <form> and NEVER type="password" so OS password managers never offer or save credentials under Botyard's origin. */}
        {isController && typeBarOpen && (
          <div
            role="region"
            aria-label="Send text to browser"
            className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-2.5 text-[12.5px]"
          >
            <div className="flex items-center gap-1.5">
              {/* Never use type="password" or autocomplete="current-password"/"new-password": OS password managers would offer Botyard's own password or prompt to save third-party credentials under Botyard's origin. */}
              <input
                ref={typeInputRef}
                type="text"
                inputMode={typeOtp ? "numeric" : "text"}
                autoComplete={typeOtp ? "one-time-code" : "off"}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={typeOtp ? "Verification code" : typeMasked ? "Hidden text to send" : "Type or paste text to send…"}
                value={typeText}
                style={typeMasked ? ({ WebkitTextSecurity: "disc" } as CSSProperties) : undefined}
                onChange={(e) => setTypeText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSendTypedText(true);
                  }
                }}
                className={cn(
                  "min-h-10 min-w-0 flex-1 rounded-control border border-line bg-ground px-2.5 text-[16px] text-ink outline-none focus:border-accent",
                  typeMasked && "[-webkit-text-security:disc]",
                )}
              />
              <Button size="sm" variant="primary" type="button" className="touch-target" disabled={!typeText || !inputActive || textSending} onClick={() => void handleSendTypedText(false)}>
                Send
              </Button>
              <Button size="sm" variant="secondary" type="button" className="touch-target" disabled={!inputActive || textSending} aria-label="Send and press Enter" onClick={() => void handleSendTypedText(true)}>
                ↵
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant={typeMasked ? "secondary" : "ghost"}
                className="touch-target"
                aria-pressed={typeMasked}
                onClick={() => setTypeMasked((v) => !v)}
              >
                Hide
              </Button>
              <Button
                size="sm"
                variant={typeOtp ? "secondary" : "ghost"}
                className="touch-target"
                aria-pressed={typeOtp}
                onClick={() => setTypeOtp((v) => !v)}
              >
                OTP code
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto touch-target"
                onClick={() => {
                  setTypeBarOpen(false);
                  setTypeText("");
                }}
              >
                Close
              </Button>
            </div>
          </div>
        )}

        {/* Touch-friendly control toolbar */}
        {isController && (
          <div
            className="flex items-center gap-1 overflow-x-auto pb-0.5"
            role="toolbar"
            aria-label="Browser shortcuts"
          >
            {expanded && (
              <>
                {navControls}
                {touchModeControls}
              </>
            )}
            <Button size="sm" variant="secondary" className="shrink-0 touch-target" onClick={() => softInputRef.current?.focus()}>
              Keyboard
            </Button>
            <Button
              size="sm"
              variant={typeBarOpen ? "secondary" : "ghost"}
              aria-pressed={typeBarOpen}
              className="shrink-0 touch-target"
              onClick={() => {
                setTypeBarOpen((open) => {
                  const next = !open;
                  if (next) requestAnimationFrame(() => typeInputRef.current?.focus());
                  else setTypeText("");
                  return next;
                });
              }}
            >
              Type…
            </Button>
            <Button size="sm" variant="ghost" className="shrink-0 touch-target" onClick={() => void handlePasteButton()}>
              Paste
            </Button>
            {TOOLBAR_CHORDS.map((c) => (
              <Button
                key={c.label}
                size="sm"
                variant="ghost"
                aria-label={c.ariaLabel}
                className="shrink-0 touch-target"
                {...keepKeyboardFocus}
                onClick={() => {
                  sendInput({ t: "key", code: c.code, key: c.key, down: true, mods: c.mods });
                  sendInput({ t: "key", code: c.code, key: c.key, down: false, mods: c.mods });
                }}
              >
                {c.label}
              </Button>
            ))}
            {touchMode === "trackpad" && (
              <Button
                size="sm"
                variant="secondary"
                aria-label="Click at cursor"
                className="shrink-0 touch-target"
                {...keepKeyboardFocus}
                onClick={() => {
                  const pos = cursorPosRef.current;
                  sendInput({ t: "move", x: pos.x, y: pos.y });
                  sendInput({ t: "down", b: 0, x: pos.x, y: pos.y });
                  sendInput({ t: "up", b: 0, x: pos.x, y: pos.y });
                  showRipple(pos.x, pos.y, false);
                }}
              >
                Click
              </Button>
            )}
            <Button
              size="sm"
              variant={dragMode ? "secondary" : "ghost"}
              aria-pressed={dragMode}
              className="shrink-0 touch-target"
              {...keepKeyboardFocus}
              onClick={() => {
                setDragMode((v) => !v);
                setRightClickNext(false);
              }}
            >
              Drag
            </Button>
            <Button
              size="sm"
              variant={touchMode === "direct" && rightClickNext ? "secondary" : "ghost"}
              aria-pressed={touchMode === "direct" ? rightClickNext : undefined}
              aria-label={touchMode === "trackpad" ? "Right-click at cursor" : undefined}
              className="shrink-0 touch-target"
              {...keepKeyboardFocus}
              onClick={() => {
                if (touchMode === "trackpad") {
                  const pos = cursorPosRef.current;
                  sendInput({ t: "move", x: pos.x, y: pos.y });
                  sendInput({ t: "down", b: 2, x: pos.x, y: pos.y });
                  sendInput({ t: "up", b: 2, x: pos.x, y: pos.y });
                  showRipple(pos.x, pos.y, true);
                } else {
                  setRightClickNext((v) => !v);
                  setDragMode(false);
                }
              }}
            >
              Right-click
            </Button>
            {expanded && canInspectScreen && (
              <>
                <Button size="sm" variant="ghost" className="shrink-0 touch-target" aria-label="Zoom out" disabled={!zoomed} {...keepKeyboardFocus} onClick={() => applyZoomStep(-1)}>
                  −
                </Button>
                <output aria-label="Screen zoom level" className="shrink-0 px-1 font-mono text-[11.5px] text-subtle">
                  {Math.round(zoom.scale * 100)}%
                </output>
                <Button size="sm" variant="ghost" className="shrink-0 touch-target" aria-label="Zoom in" disabled={zoom.scale >= 3.99} {...keepKeyboardFocus} onClick={() => applyZoomStep(1)}>
                  +
                </Button>
                {zoomed && (
                  <Button size="sm" variant="ghost" className="shrink-0 touch-target" {...keepKeyboardFocus} onClick={() => setZoom(IDENTITY_TRANSFORM)}>
                    Fit
                  </Button>
                )}
              </>
            )}
          </div>
        )}

        {controlLostNotice && !isController && (
          <div role="status" className="rounded-panel border border-line bg-surface p-2.5 text-[12px] text-ink">
            {controlLostNotice}
          </div>
        )}

        {canTakeControl && !isController && !otherController && (
          <Button
            variant="primary"
            loading={busy}
            onClick={() => void handleTakeControl({
              ...(currentOrigin ? { expectedOrigin: currentOrigin } : {}),
              ...(currentTargetId ? { expectedTargetId: currentTargetId } : {}),
            })}
          >
            Take control
          </Button>
        )}

        {isController && !handbackOpen && !expanded && (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-[12px] text-subtle">
              Your view is private — other viewers cannot see this stream while you have control.
            </p>
            <Button variant="primary" loading={busy} onClick={() => setHandbackOpen(true)}>
              Give control back
            </Button>
          </div>
        )}

        {lastDisclosure && (
          <div role="status" className="rounded-panel border border-line bg-sunken p-2.5 text-[12px] text-subtle">
            Handed back on <bdi dir="ltr" className="break-all font-mono text-ink">{stripBidi(lastDisclosure.url ?? lastDisclosure.origin ?? "page")}</bdi>
            {lastDisclosure.redacted ? " (sensitive fields redacted)" : ""}.
          </div>
        )}
      </section>
    </dialog>
  );
}
