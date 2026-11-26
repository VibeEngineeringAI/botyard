import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, IconButton } from "./controls.tsx";
import { Dialog } from "./overlay.tsx";

const levels = [1, 1.5, 2, 3, 4] as const;

interface MediaViewerProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  notice?: ReactNode;
}

export function MediaViewer({ title, onClose, children, notice }: MediaViewerProps) {
  const [level, setLevel] = useState(0);
  const scale = levels[level]!;
  const viewport = useRef<HTMLDivElement>(null);
  const center = useRef({ x: 0.5, y: 0.5 });

  function zoom(next: number) {
    const el = viewport.current;
    if (el && el.scrollWidth && el.scrollHeight) {
      center.current = {
        x: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth,
        y: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
      };
    }
    setLevel(next);
  }

  useLayoutEffect(() => {
    const el = viewport.current;
    if (el) {
      el.scrollLeft = center.current.x * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = center.current.y * el.scrollHeight - el.clientHeight / 2;
    }
  }, [level]);

  function close() {
    viewport.current?.closest("dialog")?.close();
    onClose();
  }

  const controls = (
    <>
      <IconButton label="Zoom out" disabled={level === 0} onClick={() => zoom(level - 1)}>−</IconButton>
      <output aria-label="Zoom level" className="min-w-12 self-center text-center font-mono text-[13px]">{scale * 100}%</output>
      <IconButton label="Zoom in" disabled={level === levels.length - 1} onClick={() => zoom(level + 1)}>+</IconButton>
      <Button size="sm" className="self-center" disabled={level === 0} onClick={() => zoom(0)}>Fit</Button>
    </>
  );

  return createPortal(
    <Dialog open title={<span className="block truncate">{title}</span>} onClose={close}
      className="w-[min(96vw,1440px)]!" footer={controls}>
      {notice}
      <div ref={viewport} tabIndex={0} role="region" aria-label={`Pan ${title}`}
        className="h-[min(65dvh,calc(100dvh-13rem))] overflow-auto overscroll-contain rounded-control bg-ground">
        {/* The outer box supplies scroll bounds. The inner box keeps the original layout as it scales. */}
        <div style={{ width: `${scale * 100}%`, height: `${scale * 100}%` }}>
          <div className="origin-top-left" style={{ width: `${100 / scale}%`, height: `${100 / scale}%`, transform: `scale(${scale})` }}>
            {children}
          </div>
        </div>
      </div>
    </Dialog>,
    document.body,
  );
}
