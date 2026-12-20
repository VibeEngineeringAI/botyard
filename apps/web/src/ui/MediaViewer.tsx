import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, IconButton } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { closeModalDialog, showModalDialog } from "../lib/modals.ts";

const levels = [1, 1.5, 2, 3, 4] as const;

interface MediaViewerProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  notice?: ReactNode;
  /** Supply both states to keep an interactive chart or frame mounted in place. */
  expanded?: boolean;
}

export function MediaViewer({ title, onClose, children, notice, expanded }: MediaViewerProps) {
  const modal = expanded ?? true;
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const center = useRef({ x: 0.5, y: 0.5 });
  const [level, setLevel] = useState(0);
  const scale = levels[level]!;

  useLayoutEffect(() => {
    const el = dialog.current!;
    // Promote the existing DOM subtree to the top layer without reparenting the iframe,
    // and demote it the same way: a dialog shown modally stays modal until closed.
    if (el.open) closeModalDialog(el);
    if (modal) showModalDialog(el);
    else el.setAttribute("open", "");
  }, [modal]);

  useLayoutEffect(() => {
    const el = dialog.current;
    return () => {
      if (el?.open) closeModalDialog(el);
    };
  }, []);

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
    if (modal && el) {
      el.scrollLeft = center.current.x * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = center.current.y * el.scrollHeight - el.clientHeight / 2;
    }
  }, [modal, level]);

  function close() {
    if (dialog.current) closeModalDialog(dialog.current);
    center.current = { x: 0.5, y: 0.5 };
    setLevel(0);
    onClose();
  }

  const viewer = (
    <dialog ref={dialog} role={modal ? "dialog" : "group"} aria-labelledby={modal ? titleId : undefined}
      onCancel={(event) => { event.preventDefault(); if (modal) close(); }}
      onClick={(event) => { if (modal && event.target === event.currentTarget) close(); }}
      className={modal
        ? "m-auto w-[min(96vw,1440px)] max-h-[calc(100dvh-24px)] rounded-panel border border-line bg-surface p-0 text-ink backdrop:bg-scrim"
        : "static m-0 w-full max-w-none border-0 bg-transparent p-0 text-inherit"}>
      {modal && <header className="flex items-center gap-3 border-b border-line px-4 py-2">
        <h2 id={titleId} className="m-0 min-w-0 flex-1 truncate font-display text-[18px] font-semibold">{title}</h2>
        <IconButton label="Close" onClick={close}><Icon.Close size={18} /></IconButton>
      </header>}
      {notice}
      <div ref={viewport} tabIndex={modal ? 0 : undefined} role={modal ? "region" : undefined}
        aria-label={modal ? `Pan ${title}` : undefined}
        className={modal ? "h-[min(65dvh,calc(100dvh-10rem))] overflow-auto overscroll-contain bg-ground" : undefined}>
        <div style={modal ? { width: `${scale * 100}%`, height: `${scale * 100}%` } : undefined}>
          <div style={modal ? { height: "100%", zoom: scale } : undefined}>{children}</div>
        </div>
      </div>
      {modal && <footer className="flex items-center justify-end gap-2 border-t border-line px-4 py-2">
        <IconButton label="Zoom out" disabled={level === 0} onClick={() => zoom(level - 1)}>−</IconButton>
        <output aria-label="Zoom level" className="min-w-12 text-center font-mono text-[13px]">{scale * 100}%</output>
        <IconButton label="Zoom in" disabled={level === levels.length - 1} onClick={() => zoom(level + 1)}>+</IconButton>
        <Button size="sm" disabled={level === 0} onClick={() => zoom(0)}>Fit</Button>
      </footer>}
    </dialog>
  );
  return expanded === undefined ? createPortal(viewer, document.body) : viewer;
}
