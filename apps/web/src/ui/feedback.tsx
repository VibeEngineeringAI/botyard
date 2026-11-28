/** Tabs and toasts. */
import { createContext, useCallback, useContext, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { IconButton } from "./controls.tsx";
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
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const idx = Math.max(0, items.findIndex((t) => t.key === value));
  const onKey = (e: KeyboardEvent) => {
    let n = idx;
    if (e.key === "ArrowRight") n = (idx + 1) % items.length;
    else if (e.key === "ArrowLeft") n = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = items.length - 1;
    else return;
    e.preventDefault();
    const next = items[n];
    if (next) {
      onChange(next.key);
      refs.current[n]?.focus();
    }
  };
  const active = items[idx];
  return (
    <div className={cn("flex flex-col", className)}>
      <div role="tablist" aria-label={label} onKeyDown={onKey} className="flex gap-1 overflow-x-auto border-b border-line">
        {items.map((t, i) => {
          const selected = i === idx;
          return (
            <button
              key={t.key}
              ref={(el) => {
                refs.current[i] = el;
              }}
              id={`${base}-tab-${t.key}`}
              role="tab"
              type="button"
              aria-selected={selected}
              aria-controls={`${base}-panel-${t.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(t.key)}
              className={cn(
                "-mb-px h-10 whitespace-nowrap border-b-2 px-3 text-[13px] font-medium touch-target",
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
   * How long it stays, in ms. Defaults: 8 s for errors, 4 s otherwise. `null` keeps it until it is dismissed
   * (by the person or with `dismiss`), and newer toasts never push it out. A sticky toast with an `action`
   * has no Dismiss button: it goes when the action is pressed or the caller dismisses it.
   */
  durationMs?: number | null;
}
interface ToastItem {
  id: number;
  message: ReactNode;
  tone: ToastTone;
  action?: ToastOptions["action"];
  sticky: boolean;
}
interface ToastApi {
  /** Returns the toast's id, for `dismiss`. */
  show: (message: ReactNode, tone?: ToastTone, options?: ToastOptions) => number;
  dismiss: (id: number) => void;
  error: (message: ReactNode) => void;
  success: (message: ReactNode) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const show = useCallback(
    (message: ReactNode, tone: ToastTone = "info", options: ToastOptions = {}) => {
      const id = next.current++;
      const sticky = options.durationMs === null;
      // At most four passing toasts; sticky ones stay until dismissed.
      setItems((xs) => {
        const passing = xs.filter((x) => !x.sticky);
        const drop = new Set(passing.slice(0, Math.max(0, passing.length - 3)).map((x) => x.id));
        return [...xs.filter((x) => !drop.has(x.id)), { id, message, tone, action: options.action, sticky }];
      });
      if (!sticky) setTimeout(() => dismiss(id), options.durationMs ?? (tone === "error" ? 8000 : 4000));
      return id;
    },
    [dismiss],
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
        {items.map((t) => (
          <div
            key={t.id}
            role={t.tone === "error" ? "alert" : "status"}
            className="pointer-events-auto flex w-full max-w-[380px] items-start gap-2.5 rounded-panel border border-line bg-surface py-2.5 pl-3.5 pr-1.5 text-[13px]"
          >
            <span className={cn("mt-0.5", t.tone === "error" ? "text-danger" : t.tone === "success" ? "text-ready" : "text-accent")}>
              {t.tone === "error" ? <Icon.Alert size={16} /> : t.tone === "success" ? <Icon.Check size={16} /> : <Icon.Info size={16} />}
            </span>
            <span className="flex-1 pt-px">{t.message}</span>
            {t.action && (
              <button
                type="button"
                onClick={() => {
                  dismiss(t.id);
                  t.action!.onSelect();
                }}
                className="-my-1 h-8 shrink-0 rounded-control px-2.5 text-[13px] font-semibold text-accent hover:bg-sunken touch-target"
              >
                {t.action.label}
              </button>
            )}
            {/* A sticky toast with an action is the only way back to that action (e.g. Cancel a waiting delete), so it can't be dismissed. */}
            {!(t.sticky && t.action) && (
              <IconButton label="Dismiss" size="sm" onClick={() => dismiss(t.id)}>
                <Icon.Close size={14} />
              </IconButton>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside <ToastProvider>.");
  return ctx;
}
