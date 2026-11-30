/** Tabs and toasts. */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { cn } from "../lib/cn.ts";
import { Icon } from "./icons.tsx";

// --- Tabs --------------------------------------------------------------------

export interface TabItem<K extends string> {
  key: K;
  label: ReactNode;
  panel: ReactNode;
}

/** WAI-ARIA tabs with roving focus (arrow keys, Home/End). */
export function Tabs<K extends string>({ items, value, onChange, label, className }: { items: TabItem<K>[]; value: K; onChange: (k: K) => void; label: string; className?: string }) {
  const base = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const idx = Math.max(0, items.findIndex((t) => t.key === value));
  // Focus follows the selected tab, not the key press or click: the parent may refuse a change (and may
  // move focus elsewhere, such as to a field that must be fixed first), and focus must never rest on an
  // unselected tab. Only act while focus is inside the strip so changes made elsewhere don't steal it.
  const focusSelected = () => {
    const list = listRef.current;
    if (list?.contains(document.activeElement)) list.querySelector<HTMLElement>(':scope > [aria-selected="true"]')?.focus();
  };
  // Commit the parent's answer before looking at it; a refused change leaves nothing to re-render.
  const choose = (k: K) => {
    flushSync(() => onChange(k));
    focusSelected();
  };
  // A parent that accepts later (after async work) still gets focus moved to the new selection.
  const activeKey = items[idx]?.key;
  useLayoutEffect(focusSelected, [activeKey]);
  const onKey = (e: KeyboardEvent) => {
    let n = idx;
    if (e.key === "ArrowRight") n = (idx + 1) % items.length;
    else if (e.key === "ArrowLeft") n = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = items.length - 1;
    else return;
    e.preventDefault();
    const next = items[n];
    if (next) choose(next.key);
  };
  const active = items[idx];
  return (
    <div className={cn("flex flex-col", className)}>
      <div ref={listRef} role="tablist" aria-label={label} onKeyDown={onKey} className="flex gap-1 overflow-x-auto border-b border-line">
        {items.map((t, i) => {
          const selected = i === idx;
          return (
            <button
              key={t.key}
              id={`${base}-tab-${t.key}`}
              role="tab"
              type="button"
              aria-selected={selected}
              aria-controls={`${base}-panel-${t.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => choose(t.key)}
              className={cn(
                "-mb-px h-10 shrink-0 whitespace-nowrap border-b-2 px-3 text-[13px] font-medium touch-target",
                selected ? "border-accent text-ink" : "border-transparent text-subtle hover:text-ink",
              )}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      {active && (
        <div role="tabpanel" id={`${base}-panel-${active.key}`} aria-labelledby={`${base}-tab-${active.key}`} tabIndex={0} className="pt-4 focus-visible:outline-offset-4">
          {active.panel}
        </div>
      )}
    </div>
  );
}

// --- Toasts ------------------------------------------------------------------

export type ToastTone = "info" | "success" | "error";
export interface ToastOptions {
  /** A button in the toast, such as Undo. Pressing it runs `onSelect` and dismisses the toast. */
  action?: { label: string; onSelect: () => void };
  /**
   * How long it stays, in ms. Defaults: 8 s for errors, 2.5 s for confirmations (success/info with no action),
   * 4 s for toasts with an action. `null` keeps it until it is dismissed (by the person or with `dismiss`),
   * and newer toasts never push it out. A sticky toast with an `action` has no Dismiss button: it goes when
   * the action is pressed or the caller dismisses it.
   */
  durationMs?: number | null;
}
interface ToastItem {
  id: number;
  message: ReactNode;
  tone: ToastTone;
  action?: ToastOptions["action"];
  sticky: boolean;
  leaving: boolean;
}
interface ToastApi {
  /** Returns the toast's id, for `dismiss`. */
  show: (message: ReactNode, tone?: ToastTone, options?: ToastOptions) => number;
  dismiss: (id: number) => void;
  error: (message: ReactNode) => void;
  success: (message: ReactNode) => void;
}

const MAX_PASSING_TOASTS = 4;
const TOAST_EXIT_MS = 200;
const CONFIRMATION_DURATION_MS = 2500;
const ACTION_DURATION_MS = 4000;
const ERROR_DURATION_MS = 8000;

function isConfirmation(t: Pick<ToastItem, "tone" | "action" | "sticky">): boolean {
  return t.tone !== "error" && !t.action && !t.sticky;
}

function defaultDurationMs(tone: ToastTone, hasAction: boolean): number {
  if (tone === "error") return ERROR_DURATION_MS;
  return hasAction ? ACTION_DURATION_MS : CONFIRMATION_DURATION_MS;
}

function toneColor(tone: ToastTone): string {
  return tone === "error" ? "text-danger" : tone === "success" ? "text-ready" : "text-accent";
}

function toneIcon(tone: ToastTone) {
  return tone === "error" ? <Icon.Alert size={14} /> : tone === "success" ? <Icon.Check size={14} /> : <Icon.Info size={14} />;
}

const toastShell =
  "toast-item flex w-fit max-w-[min(380px,100%)] rounded-[22px] border border-line bg-surface text-[13px] leading-[18px] text-ink " +
  "shadow-[0_1px_2px_rgb(0_0_0/0.04),0_4px_16px_-8px_rgb(0_0_0/0.12)]";

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  // Track live ids and timers in refs so double-dismiss, rapid action clicks and evictions stay race-free
  // without putting side effects inside React state updaters.
  const activeIds = useRef(new Set<number>());
  const activePassingIds = useRef<number[]>([]);
  const autoTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const exitTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const clearAutoTimer = useCallback((id: number) => {
    const timer = autoTimers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      autoTimers.current.delete(id);
    }
  }, []);

  const scheduleRemove = useCallback((id: number) => {
    if (exitTimers.current.has(id)) return;
    const timer = setTimeout(() => {
      exitTimers.current.delete(id);
      setItems((xs) => xs.filter((x) => x.id !== id));
    }, TOAST_EXIT_MS);
    exitTimers.current.set(id, timer);
  }, []);

  const startDismiss = useCallback(
    (id: number): boolean => {
      if (!activeIds.current.delete(id)) return false;
      const passingIdx = activePassingIds.current.indexOf(id);
      if (passingIdx !== -1) activePassingIds.current.splice(passingIdx, 1);
      clearAutoTimer(id);
      scheduleRemove(id);
      setItems((xs) => xs.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
      return true;
    },
    [clearAutoTimer, scheduleRemove],
  );

  const dismiss = useCallback((id: number) => {
    startDismiss(id);
  }, [startDismiss]);

  useEffect(
    () => () => {
      for (const timer of autoTimers.current.values()) clearTimeout(timer);
      for (const timer of exitTimers.current.values()) clearTimeout(timer);
      autoTimers.current.clear();
      exitTimers.current.clear();
      activeIds.current.clear();
      activePassingIds.current.length = 0;
    },
    [],
  );

  const show = useCallback(
    (message: ReactNode, tone: ToastTone = "info", options: ToastOptions = {}) => {
      const id = next.current++;
      const sticky = options.durationMs === null;
      activeIds.current.add(id);

      // At most four active passing toasts; sticky ones stay until dismissed.
      const evicted: number[] = [];
      if (!sticky) {
        activePassingIds.current.push(id);
        while (activePassingIds.current.length > MAX_PASSING_TOASTS) {
          const oldId = activePassingIds.current.shift()!;
          if (activeIds.current.delete(oldId)) evicted.push(oldId);
        }
      }
      for (const oldId of evicted) {
        clearAutoTimer(oldId);
        scheduleRemove(oldId);
      }

      const evictedSet = evicted.length ? new Set(evicted) : null;
      setItems((xs) => [
        ...(evictedSet ? xs.map((x) => (evictedSet.has(x.id) ? { ...x, leaving: true } : x)) : xs),
        { id, message, tone, action: options.action, sticky, leaving: false },
      ]);

      if (!sticky) {
        const delay = options.durationMs ?? defaultDurationMs(tone, Boolean(options.action));
        const timer = setTimeout(() => {
          autoTimers.current.delete(id);
          startDismiss(id);
        }, delay);
        autoTimers.current.set(id, timer);
      }
      return id;
    },
    [clearAutoTimer, scheduleRemove, startDismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      show,
      dismiss,
      error: (m) => void show(m, "error"),
      success: (m) => void show(m, "success"),
    }),
    [show, dismiss],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-0 bottom-[calc(72px+env(safe-area-inset-bottom))] z-50 flex flex-col items-center gap-2 px-4 shell:bottom-6 shell:items-end shell:px-6"
      >
        {items.map((t) => {
          const confirmation = isConfirmation(t);
          // A sticky toast with an action is the only way back to that action (e.g. Cancel a waiting delete), so it can't be dismissed.
          const showDismiss = !confirmation && !(t.sticky && t.action);
          return (
            <div
              key={t.id}
              role={t.tone === "error" ? "alert" : "status"}
              data-leaving={t.leaving ? "true" : undefined}
              className={cn(
                toastShell,
                t.leaving ? "pointer-events-none" : "pointer-events-auto",
                !confirmation && "items-start gap-2 py-2 pl-3",
                !confirmation && (showDismiss ? "pr-1" : t.action ? "pr-1.5" : "pr-3.5"),
              )}
            >
              {confirmation ? (
                <button
                  type="button"
                  tabIndex={t.leaving ? -1 : undefined}
                  onClick={() => dismiss(t.id)}
                  className="flex min-w-0 cursor-pointer items-start gap-2 rounded-[22px] py-2 pl-3 pr-3.5 text-left"
                >
                  <span className={cn("mt-0.5 shrink-0", toneColor(t.tone))}>{toneIcon(t.tone)}</span>
                  <span className="min-w-0">{t.message}</span>
                </button>
              ) : (
                <>
                  <span className={cn("mt-0.5 shrink-0", toneColor(t.tone))}>{toneIcon(t.tone)}</span>
                  <span className="min-w-0 flex-1">{t.message}</span>
                  {t.action && (
                    <button
                      type="button"
                      tabIndex={t.leaving ? -1 : undefined}
                      onClick={() => {
                        if (!startDismiss(t.id)) return;
                        t.action!.onSelect();
                      }}
                      className="-my-[5px] h-7 shrink-0 cursor-pointer rounded-full px-2.5 text-[13px] font-semibold text-accent transition-colors hover:bg-sunken touch-target"
                    >
                      {t.action.label}
                    </button>
                  )}
                  {showDismiss && (
                    <button
                      type="button"
                      aria-label="Dismiss"
                      title="Dismiss"
                      tabIndex={t.leaving ? -1 : undefined}
                      onClick={() => dismiss(t.id)}
                      className="-my-[5px] inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-subtle transition-colors hover:bg-sunken hover:text-ink touch-target"
                    >
                      <Icon.Close size={13} />
                    </button>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside <ToastProvider>.");
  return ctx;
}
