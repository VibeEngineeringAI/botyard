import { useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { ComplexityTier } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { COMPLEXITY_LABEL } from "./logic.ts";

export interface Thresholds {
  standard: number;
  complex: number;
}

const pct = (v: number) => `${Math.min(100, Math.max(0, v * 100))}%`;
const segmentClass: Record<ComplexityTier, string> = {
  simple: "bg-sunken",
  standard: "bg-accent/15",
  complex: "bg-accent/35",
};

/**
 * The 0 to 1 complexity scale split at the two thresholds, with the tier
 * names under each segment. `children` draws on top (a score marker, handles).
 */
function Track({ thresholds, band, children, className }: { thresholds: Thresholds; band?: number; children?: ReactNode; className?: string }) {
  const segments: [ComplexityTier, number, number][] = [
    ["simple", 0, thresholds.standard],
    ["standard", thresholds.standard, thresholds.complex],
    ["complex", thresholds.complex, 1],
  ];
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <div className="relative h-6">
        <div className="absolute inset-x-0 top-1/2 h-3 -translate-y-1/2 overflow-hidden rounded-full border border-line">
          {segments.map(([tier, from, to]) => (
            <span key={tier} className={cn("absolute inset-y-0", segmentClass[tier])} style={{ left: pct(from), width: pct(to - from) }} />
          ))}
          {band !== undefined &&
            band > 0 &&
            [thresholds.standard, thresholds.complex].map((t, i) => (
              <span
                key={i}
                aria-hidden="true"
                className="absolute inset-y-0 bg-[repeating-linear-gradient(135deg,var(--line)_0_3px,transparent_3px_6px)]"
                style={{ left: pct(t - band), width: pct(Math.min(1, t + band) - Math.max(0, t - band)) }}
              />
            ))}
        </div>
        {children}
      </div>
      <div className="relative h-4 text-[11.5px] text-subtle" aria-hidden="true">
        {segments.map(([tier, from, to]) =>
          to - from >= 0.08 ? (
            <span key={tier} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: pct((from + to) / 2) }}>
              {COMPLEXITY_LABEL[tier]}
            </span>
          ) : null,
        )}
      </div>
    </div>
  );
}

/** Read-only: where a score fell. */
export function ScoreTrack({ score, thresholds, band, label = "Complexity score" }: { score: number; thresholds: Thresholds; band?: number; label?: string }) {
  return (
    <div role="img" aria-label={`${label} ${score.toFixed(2)} on a scale of 0 to 1. Standard from ${thresholds.standard.toFixed(2)}, complex from ${thresholds.complex.toFixed(2)}.`}>
      <Track thresholds={thresholds} band={band}>
        <span className="absolute top-1/2 h-6 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink" style={{ left: pct(score) }} />
        <span className="absolute -top-0.5 -translate-x-1/2 -translate-y-full font-mono text-[11.5px]" style={{ left: pct(score) }}>
          {score.toFixed(2)}
        </span>
      </Track>
    </div>
  );
}

const STEP = 0.01;
const BIG_STEP = 0.1;
const round = (v: number) => Math.round(v * 100) / 100;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * The range one handle may move in: anywhere from 0 to 1 that does not pass the
 * other handle (they may meet, which leaves the tier between them empty, as the
 * API allows). Stored thresholds that are already crossed keep the handle's own
 * value inside its range, so a key press never jumps it.
 */
export function thresholdRange(t: Thresholds, which: keyof Thresholds): [number, number] {
  if (which === "standard") return [0, clamp(Math.max(t.complex, t.standard), 0, 1)];
  return [clamp(Math.min(t.standard, t.complex), 0, 1), 1];
}

/** Moves one threshold within its range (see `thresholdRange`); the other is never changed. */
export function setThreshold(t: Thresholds, which: keyof Thresholds, value: number): Thresholds {
  const [lo, hi] = thresholdRange(t, which);
  return { ...t, [which]: clamp(round(value), lo, hi) };
}

/**
 * Both thresholds on one track: two sliders (`role="slider"`) that may meet
 * but not cross. Arrow keys move by 0.01, Page Up/Down by 0.1, Home/End to the limits.
 */
export function ThresholdSlider({ value, onChange, band, labelledBy }: { value: Thresholds; onChange: (t: Thresholds) => void; band?: number; labelledBy?: string }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<keyof Thresholds | "either" | null>(null);

  const fromPointer = (clientX: number) => {
    const r = trackRef.current?.getBoundingClientRect();
    if (!r || r.width === 0) return undefined;
    return (clientX - r.left) / r.width;
  };

  const onKey = (which: keyof Thresholds) => (e: KeyboardEvent) => {
    const cur = value[which];
    let next: number;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = cur + STEP;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = cur - STEP;
    else if (e.key === "PageUp") next = cur + BIG_STEP;
    else if (e.key === "PageDown") next = cur - BIG_STEP;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = 1;
    else return;
    e.preventDefault();
    const moved = setThreshold(value, which, next);
    // A key that cannot move the handle changes nothing, so an untouched value is saved as it was.
    if (moved[which] !== cur) onChange(moved);
  };

  /** Moves `which` toward `v`, reporting only a real change. */
  const moveTo = (which: keyof Thresholds, v: number) => {
    const moved = setThreshold(value, which, v);
    if (moved[which] !== value[which]) onChange(moved);
  };

  const onTrackDown = (e: ReactPointerEvent) => {
    const v = fromPointer(e.clientX);
    if (v === undefined) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    const pressed = (e.target as HTMLElement).closest<HTMLElement>("[data-handle]")?.dataset.handle as keyof Thresholds | undefined;
    const together = value.standard === value.complex;
    if (pressed && !together) {
      // Pressing a handle grabs it where it is: focusing it must not nudge its value.
      dragging.current = pressed;
      trackRef.current?.querySelector<HTMLElement>(`[data-handle="${pressed}"]`)?.focus();
      return;
    }
    if (together && (pressed || v === value.standard)) {
      // Handles on top of each other: which one moves is decided by the drag's direction.
      dragging.current = "either";
      trackRef.current?.querySelector<HTMLElement>(`[data-handle="standard"]`)?.focus();
      return;
    }
    // Grab whichever handle is closer; when they sit together, the one on the pointer's side.
    const which: keyof Thresholds = v < value.standard || (value.standard !== value.complex && Math.abs(v - value.standard) <= Math.abs(v - value.complex)) ? "standard" : "complex";
    dragging.current = which;
    moveTo(which, v);
    trackRef.current?.querySelector<HTMLElement>(`[data-handle="${which}"]`)?.focus();
  };
  const onTrackMove = (e: ReactPointerEvent) => {
    if (!dragging.current) return;
    const v = fromPointer(e.clientX);
    if (v === undefined) return;
    if (dragging.current === "either") {
      if (v === value.standard) return;
      dragging.current = v > value.standard ? "complex" : "standard";
      trackRef.current?.querySelector<HTMLElement>(`[data-handle="${dragging.current}"]`)?.focus();
    }
    moveTo(dragging.current, v);
  };
  const stop = () => {
    dragging.current = null;
  };

  const handle = (which: keyof Thresholds, label: string, [min, max]: [number, number]) => (
    <span
      data-handle={which}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value[which]}
      aria-valuetext={`${value[which].toFixed(2)}: ${which === "standard" ? "standard" : "complex"} from here`}
      onKeyDown={onKey(which)}
      className="absolute top-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-full border-2 border-accent bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent pointer-coarse:size-8"
      style={{ left: pct(value[which]) }}
    >
      <span className="size-1.5 rounded-full bg-accent" />
    </span>
  );

  return (
    <div role="group" aria-labelledby={labelledBy} className="flex flex-col gap-1">
      <div ref={trackRef} className="touch-none select-none" onPointerDown={onTrackDown} onPointerMove={onTrackMove} onPointerUp={stop} onPointerCancel={stop}>
        <Track thresholds={value} band={band}>
          {handle("standard", "Standard starts at", thresholdRange(value, "standard"))}
          {handle("complex", "Complex starts at", thresholdRange(value, "complex"))}
        </Track>
      </div>
      <div className="flex justify-between font-mono text-[12px] text-subtle">
        <span>0</span>
        <span>
          Standard from <span className="text-ink">{value.standard.toFixed(2)}</span> · Complex from <span className="text-ink">{value.complex.toFixed(2)}</span>
        </span>
        <span>1</span>
      </div>
    </div>
  );
}
