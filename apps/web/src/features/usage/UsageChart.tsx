import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import { MediaViewer } from "../../ui/MediaViewer.tsx";
import { cn } from "../../lib/cn.ts";
import { niceCeiling, periodLabel } from "./logic.ts";

export interface ChartSeries {
  key: string;
  label: string;
  /** Colour slot 0..6, or "other" for everything past the seventh series. */
  slot: number | "other";
}

export const seriesColor = (slot: ChartSeries["slot"]) => `var(--series-${slot})`;

export interface UsageChartProps {
  /** What the columns are, for screen readers: "Spend per day by bot". */
  label: string;
  periods: readonly string[];
  /** Bottom of the stack first. */
  series: readonly ChartSeries[];
  /** The value of one series in one period. */
  value: (seriesKey: string, period: string) => number;
  format: (n: number) => string;
  /**
   * The words for a zero: for the whole chart (no period) and for one column.
   * Spend and tokens can be zero where calls were made, so they must not say "No calls" then.
   */
  zero?: (period?: string) => string;
  className?: string;
}

const noCalls = (period?: string) => (period === undefined ? "No calls in this period" : "No calls");

export function UsageChart(props: UsageChartProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-1">
      {open && <div aria-hidden="true" className="h-[140px]" />}
      <MediaViewer expanded={open} title={props.label} onClose={() => setOpen(false)}>
        <ChartPlot {...props} className={open ? "h-full grid-rows-[1fr_auto] p-4" : props.className}
          onExpand={open ? undefined : () => setOpen(true)} />
      </MediaViewer>
      <button type="button" aria-haspopup="dialog" aria-label={`Enlarge ${props.label}`} onClick={() => setOpen(true)}
        className="touch-target self-end cursor-zoom-in rounded-control px-1.5 py-0.5 text-[12px] text-subtle hover:bg-sunken hover:text-ink">
        Enlarge
      </button>
    </div>
  );
}

/**
 * Stacked columns over time. One scale, a 2px gap between touching marks, and
 * a readout of every series for the column under the pointer (or reached with
 * the arrow keys). The table below the charts has the same figures.
 */
function ChartPlot({ label, periods, series, value, format, zero = noCalls, className, onExpand }: UsageChartProps & { onExpand?: () => void }) {
  const [active, setActive] = useState<number | null>(null);
  const readoutId = useId();
  const columns = useMemo(() => periods.map((period) => {
    const values = series.map((s) => value(s.key, period));
    return { period, values, total: values.reduce((sum, v) => sum + v, 0) };
  }), [periods, series, value]);
  const max = niceCeiling(Math.max(0, ...columns.map((c) => c.total)));
  const empty = columns.every((c) => c.total === 0);
  const dense = columns.length > 45;
  const shown = active === null ? undefined : columns[active];

  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    setActive(Math.min(columns.length - 1, Math.max(0, Math.floor(((e.clientX - box.left) / box.width) * columns.length))));
  };
  const step = (e: KeyboardEvent<HTMLDivElement>) => {
    if (onExpand && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      onExpand();
      return;
    }
    const move = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (e.key === "Escape") setActive(null);
    if (!move) return;
    e.preventDefault();
    setActive((at) => Math.min(columns.length - 1, Math.max(0, (at ?? (move > 0 ? -1 : columns.length)) + move)));
  };
  const ticks = [0, Math.floor((columns.length - 1) / 2), columns.length - 1].filter((index, at, all) => index >= 0 && all.indexOf(index) === at);
  const left = active !== null && active < columns.length / 2;

  return (
    <div className={cn("usage-viz grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1", className)}>
      <div aria-hidden="true" className="flex flex-col justify-between text-right font-mono text-[10.5px] leading-none text-subtle">
        <span>{format(max)}</span>
        <span>{format(max / 2)}</span>
        <span>0</span>
      </div>
      <div className={cn("relative", onExpand && "h-[120px]")}>
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex flex-col justify-between">
          <span className="border-t border-line" />
          <span className="border-t border-line" />
          <span className="border-t border-line" />
        </div>
        <div
          role="img"
          aria-keyshortcuts={onExpand ? "Enter Space" : undefined}
          onClick={onExpand}
          title={onExpand ? "Enlarge chart" : undefined}
          tabIndex={0}
          aria-label={label}
          aria-describedby={shown ? readoutId : undefined}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
          onKeyDown={step}
          className={cn("absolute inset-0 flex items-end rounded-[2px] outline-offset-4", onExpand && "cursor-zoom-in")}
        >
          {columns.map((column, index) => (
            <div key={column.period} className={cn("flex h-full min-w-0 flex-1 items-end justify-center", dense ? "px-[0.5px]" : "px-px", index === active && "bg-sunken")}>
              {column.total > 0 && (
                <div data-column={column.period} className="flex w-full max-w-[24px] flex-col-reverse overflow-hidden" style={{ height: `${(column.total / max) * 100}%`, minHeight: 2, borderRadius: dense ? 0 : "4px 4px 0 0" }}>
                  {column.values.map((v, at) => v > 0 && <div key={series[at]!.key} className="min-h-px border-surface [&:not(:first-child)]:border-b-2" style={{ flex: `${v} 0 0`, background: seriesColor(series[at]!.slot) }} />)}
                </div>
              )}
            </div>
          ))}
        </div>
        {empty && <p className="pointer-events-none absolute inset-0 m-0 flex items-center justify-center text-[12.5px] text-subtle">{zero()}</p>}
        {shown && active !== null && (
          <div
            id={readoutId}
            role="status"
            className="pointer-events-none absolute top-0 z-10 flex min-w-[150px] max-w-[240px] flex-col gap-1 rounded-control border border-line bg-surface px-2.5 py-2 text-[12px] shadow-lg"
            style={left ? { left: `calc(${((active + 1) / columns.length) * 100}% + 6px)` } : { right: `calc(${(1 - active / columns.length) * 100}% + 6px)` }}
          >
            <span className="font-medium">{periodLabel(shown.period, true)}</span>
            {shown.total === 0 ? (
              <span className="text-subtle">{zero(shown.period)}</span>
            ) : (
              <>
                {series.map((s, at) => ({ s, v: shown.values[at]! })).filter(({ v }) => v > 0).reverse().map(({ s, v }) => (
                  <span key={s.key} className="flex items-center gap-1.5">
                    <span aria-hidden="true" className="h-[2px] w-2.5 shrink-0 rounded-full" style={{ background: seriesColor(s.slot) }} />
                    <span className="min-w-0 flex-1 truncate text-subtle">{s.label}</span>
                    <span className="font-mono font-medium">{format(v)}</span>
                  </span>
                ))}
                {shown.values.filter((v) => v > 0).length > 1 && (
                  <span className="flex items-center justify-between gap-3 border-t border-line pt-1">
                    <span className="text-subtle">Total</span>
                    <span className="font-mono font-medium">{format(shown.total)}</span>
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </div>
      <span />
      <div aria-hidden="true" className="flex justify-between font-mono text-[10.5px] leading-none text-subtle">
        {ticks.map((index) => (
          <span key={index}>{periodLabel(columns[index]!.period)}</span>
        ))}
      </div>
    </div>
  );
}
