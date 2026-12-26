import { useEffect, useRef, useState } from "react";
import type { Computer } from "@botyard/core";
import type { ReactNode } from "react";
import { ApiError, errorMessage, request } from "../../lib/api.ts";
import { onSessionBoundary } from "../../lib/session.ts";
import { captureSession } from "../../lib/connection.ts";
import { Button } from "../../ui/index.ts";

import { useSessionScope } from "./execSessions.ts";
import { workspaceUrl } from "./workspaceFiles.ts";
import "@xterm/xterm/css/xterm.css";

interface Output { cursor: number; data: string; truncated: boolean; ended: boolean }
type Status = "Ready" | "Connecting" | "Live" | "Disconnected" | "Ended";

// Only the opaque session reference survives a refresh. The server checks the signed-in owner.
const memory = new Map<string, string>();
onSessionBoundary(() => {
  for (const key of memory.keys()) remember(key);
});
function remember(key: string, id?: string) {
  if (id) memory.set(key, id);
  else memory.delete(key);
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch { /* Private browsing may disable session storage. */ }
}
function saved(key: string) {
  try { return sessionStorage.getItem(key) || memory.get(key); }
  catch { return memory.get(key); }
}

export function TerminalPanel({ computer, children, inline }: { computer: Computer; children: ReactNode; inline?: boolean }) {
  const scope = useSessionScope();
  const [interactive, setInteractive] = useState(!!inline && computer.provider !== "mock");
  const key = "botyard:terminal:" + scope + ":" + computer.id;
  return <div className="flex min-w-0 flex-col gap-3">
    {computer.provider !== "mock" && <div className="flex gap-1" role="group" aria-label="Terminal mode">
      {["Interactive", "Run once"].map((label, index) => <Button key={label} size="sm"
        aria-pressed={interactive === (index === 0)} variant={interactive === (index === 0) ? "primary" : "ghost"}
        onClick={() => setInteractive(index === 0)}>{label}</Button>)}
    </div>}
    {interactive ? <Shell key={key} storageKey={key} url={workspaceUrl(computer.id)} /> : children}
  </div>;
}

function Shell({ storageKey, url }: { storageKey: string; url: string }) {
  const host = useRef<HTMLDivElement>(null);
  const send = useRef<(data: string) => void>(() => {});
  const [attempt, setAttempt] = useState(() => saved(storageKey) ? 1 : 0);
  const [status, setStatus] = useState<Status>("Ready");
  const [problem, setProblem] = useState("");
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    const session = captureSession();
    const signal = AbortSignal.any([controller.signal, session.signal]);
    const post = <T,>(body: object) => request<T>("POST", url, { body, signal });
    let dispose: (() => void) | undefined;
    let active = true;
    function fail(error: unknown) {
      if (signal.aborted || !active) return;
      active = false;
      if (error instanceof ApiError && error.status === 404) {
        remember(storageKey);
        setProblem("This terminal is unavailable or expired. Start a new shell or use Run once.");
      } else setProblem(errorMessage(error));
      setStatus("Disconnected");
      controller.abort();
    }
    async function connect() {
      setStatus("Connecting");
      setProblem("");
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (signal.aborted || !host.current) return;
      const term = new Terminal({
        fontSize: 13, fontFamily: "ui-monospace, monospace", cursorBlink: true, scrollback: 3000,
        screenReaderMode: true, disableStdin: true,
        theme: { background: "#10151c", foreground: "#e0e9f2", cursor: "#89e8c7", selectionBackground: "#385166" },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      const observer = new ResizeObserver(() => { if (active) fit.fit(); });
      dispose = () => { observer.disconnect(); term.dispose(); };
      term.open(host.current);
      fit.fit();
      const size = () => ({ cols: Math.min(500, term.cols), rows: Math.min(250, term.rows) });
      const prior = saved(storageKey);
      const id = prior ?? (await post<{ id: string }>({ action: "open", ...size() })).id;
      if (signal.aborted) return;
      remember(storageKey, id);
      if (prior) await post({ action: "resize", id, ...size() });
      let pending = Promise.resolve();
      const queue = (body: object) => {
        pending = pending.then(async () => {
          if (active && !signal.aborted) await post({ ...body, id });
        }).catch(fail);
      };
      let cursor = 0;
      async function receive() {
        const chunk = await post<Output>({ action: "read", id, cursor });
        if (signal.aborted) return false;
        if (chunk.truncated) term.writeln("\r\n[Older output omitted]");
        if (chunk.data) await new Promise<void>(resolve => term.write(Uint8Array.from(atob(chunk.data), ch => ch.charCodeAt(0)), resolve));
        cursor = chunk.cursor;
        if (chunk.ended && !signal.aborted) {
          active = false;
          term.options.disableStdin = true;
          remember(storageKey);
          setStatus("Ended");
        }
        return active && !signal.aborted;
      }
      // Replay before subscribing to keyboard events so terminal queries in history aren't answered twice.
      if (prior && !(await receive())) return;
      if (signal.aborted) return;
      term.onResize(() => queue({ action: "resize", ...size() }));
      observer.observe(host.current);
      term.options.disableStdin = false;
      term.onData(data => {
        if (data.length > 256 * 1024) {
          setProblem("Paste up to 256 KiB at once. Use Files for larger content.");
          return;
        }
        for (let start = 0; start < data.length;) {
          let end = Math.min(data.length, start + 4096);
          if (end < data.length && /[\uD800-\uDBFF]/.test(data.charAt(end - 1))) end--;
          queue({ action: "input", data: data.slice(start, end) });
          start = end;
        }
      });
      send.current = data => { term.focus(); queue({ action: "input", data }); };
      setStatus("Live");
      term.focus();
      while (active && !signal.aborted && await receive()) { /* Long poll until detached. */ }
    }
    void connect().catch(fail);
    return () => {
      active = false;
      controller.abort();
      dispose?.();
      send.current = () => {};
    };
  }, [attempt, storageKey, url]);

  async function end() {
    const id = saved(storageKey);
    if (!id) return;
    setClosing(true);
    try {
      await request("POST", url, { body: { action: "close", id } });
      remember(storageKey);
      setAttempt(0);
      setStatus("Ready");
      setProblem("");
    } catch (err) {
      setProblem(errorMessage(err));
    } finally { setClosing(false); }
  }
  const live = status === "Live";
  return <section aria-label="Interactive shell" className="flex min-w-0 flex-col gap-2">
    <div className="overflow-hidden rounded-panel bg-[#10151c] text-[#e0e9f2]">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-xs">
        <span aria-hidden className={live ? "size-2 rounded-full bg-emerald-300" : "size-2 rounded-full bg-slate-500"} />
        <span role="status">{status}</span><span className="ml-auto font-mono">/bin/sh</span>
      </div>
      {!attempt && <div className="flex flex-col items-start gap-3 p-4">
        <strong className="font-mono text-sm text-emerald-200">$ _</strong>
        <p className="m-0 text-sm">Run interactive commands and keep your working directory between visits.</p>
        <Button size="sm" variant="primary" onClick={() => setAttempt(1)}>Start shell</Button>
      </div>}
      <div ref={host} className={attempt ? "h-[clamp(260px,48dvh,720px)] min-w-0 p-2" : "hidden"} />
    </div>
    {problem && <p role="alert" className="m-0 text-sm text-danger">{problem}</p>}
    <div className="flex flex-wrap items-center gap-1">
      {live && [["Esc", "\x1b"], ["Tab", "\t"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["Ctrl+C", "\x03"]].map(([label, data]) =>
        <Button key={label} size="sm" aria-label={label === "↑" ? "Up arrow" : label === "↓" ? "Down arrow" : label} onClick={() => send.current(data!)}>{label}</Button>)}
      {(status === "Disconnected" || status === "Ended") && <Button size="sm" onClick={() => setAttempt(n => n + 1)}>
        {saved(storageKey) ? "Reconnect" : "Start new shell"}
      </Button>}
      {(live || status === "Disconnected" && saved(storageKey)) && <Button className="ml-auto" size="sm" variant="ghost" loading={closing} onClick={end}>End shell</Button>}
    </div>
    <p className="m-0 text-xs text-subtle">The shell stays open for 10 minutes after you leave. Ending it stops running commands.</p>
  </section>;
}
