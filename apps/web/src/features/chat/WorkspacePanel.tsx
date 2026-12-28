import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

const minimum = 340;
const chatMinimum = 380;

/** Keep both panes mounted during a resize so the browser lease and terminal drafts survive. */
export function WorkspacePanel({ label, tab, children }: { label: string; tab: string; children: ReactNode }) {
  const id = useId();
  const pane = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [custom, setCustom] = useState<number>();
  const tool = tab !== "details";
  const maximum = Math.max(minimum, available - chatMinimum);
  const normal = Math.min(680, Math.round(available / 2));
  const clamp = (value: number) => Math.min(maximum, Math.max(minimum, value));
  const width = tool ? clamp(custom ?? normal) : minimum;

  useLayoutEffect(() => {
    const parent = pane.current?.parentElement;
    if (!parent) return;
    const measure = () => setAvailable(parent.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [tab]);

  return (
    <aside ref={pane} aria-label={label} style={{ width }} className="relative shrink-0 border-l border-line bg-surface">
      {tool && (
        <div
          role="separator"
          aria-label="Resize computer workspace"
          aria-orientation="vertical"
          aria-controls={id}
          aria-valuemin={minimum}
          aria-valuemax={maximum}
          aria-valuenow={width}
          aria-valuetext={`${width} pixels wide`}
          title="Drag to resize, or double-click to reset"
          tabIndex={0}
          className="group absolute inset-y-0 -left-1.5 z-10 flex w-3 touch-none cursor-col-resize items-center justify-center select-none"
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId) || !pane.current) return;
            setCustom(clamp(Math.round(pane.current.getBoundingClientRect().right - event.clientX)));
          }}
          onDoubleClick={() => setCustom(undefined)}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 80 : 20;
            const next = { ArrowLeft: width + step, ArrowRight: width - step, Home: minimum, End: maximum, Enter: normal }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            setCustom(event.key === "Enter" ? undefined : clamp(next));
          }}
        >
          <span className="h-12 w-1 rounded-full bg-line group-hover:bg-accent group-focus-visible:bg-accent group-active:bg-accent" />
        </div>
      )}
      <div ref={scroller} id={id} className="h-full overflow-y-auto">{children}</div>
    </aside>
  );
}
