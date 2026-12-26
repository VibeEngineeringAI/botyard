import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Computer } from "@botyard/core";
import { ApiError, errorMessage, request } from "../../lib/api.ts";
import { captureSession, getApiBaseUrl, isCurrentSession } from "../../lib/connection.ts";
import { onSessionBoundary } from "../../lib/session.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button } from "../../ui/index.ts";
import { useSessionScope } from "./execSessions.ts";
import { workspaceUrl } from "./workspaceFiles.ts";
import "@xterm/xterm/css/xterm.css";

type TerminalWrite = { action: "input"; data: string } | { action: "resize"; cols: number; rows: number };
interface Output { cursor: number; data: string; truncated: boolean; ended: boolean }
type Status = "Ready" | "Connecting" | "Live" | "Offline" | "Reconnecting" | "Disconnected" | "Ended";
const backoff = [500, 1000, 2000, 4000, 8000, 16000];

// The generation in sessionScope resets on reload. Persist only the shell reference,
// scoped to the viewer, server and computer. The server checks the owning login too.
const prefix = "botyard:terminal:";
const memory = new Map<string, string>();
onSessionBoundary(() => {
  memory.clear();
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Private browsing may disable session storage. */ }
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

function transient(error: unknown) {
  return error instanceof ApiError
    ? error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500
    : error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError");
}

function waitToReconnect(delay: number, signal: AbortSignal, status: (value: Status) => void) {
  return new Promise<void>(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      window.removeEventListener("online", check);
      window.removeEventListener("offline", check);
      document.removeEventListener("visibilitychange", check);
      resolve();
    }
    function check() {
      clearTimeout(timer);
      status(navigator.onLine === false ? "Offline" : "Reconnecting");
      if (navigator.onLine !== false && document.visibilityState !== "hidden") {
        if (!delay) done();
        else timer = setTimeout(done, delay);
      }
      // Wake immediately when the connection or the tab comes back.
      delay = 0;
    }
    signal.addEventListener("abort", done);
    window.addEventListener("online", check);
    window.addEventListener("offline", check);
    document.addEventListener("visibilitychange", check);
    check();
  });
}

export function TerminalPanel({ computer, children, inline }: { computer: Computer; children: ReactNode; inline?: boolean }) {
  const scope = useSessionScope();
  const { user } = useViewer();
  const [interactive, setInteractive] = useState(!!inline && computer.provider !== "mock");
  const key = prefix + JSON.stringify([getApiBaseUrl(), user.id, computer.id]);
  return <div className="flex min-w-0 flex-col gap-3">
    {computer.provider !== "mock" && <div className="flex gap-1" role="group" aria-label="Terminal mode">
      {["Interactive", "Run once"].map((label, index) => <Button key={label} size="sm"
        className="max-shell:min-h-11" aria-pressed={interactive === (index === 0)} variant={interactive === (index === 0) ? "primary" : "ghost"}
        onClick={() => setInteractive(index === 0)}>{label}</Button>)}
    </div>}
    {interactive ? <Shell key={scope + key} storageKey={key} url={workspaceUrl(computer.id)} /> : children}
  </div>;
}

function Shell({ storageKey, url }: { storageKey: string; url: string }) {
  const host = useRef<HTMLDivElement>(null);
  const send = useRef<(data: string) => void>(() => {});
  const stop = useRef<AbortController | null>(null);
  const [attempt, setAttempt] = useState<{ id?: string } | null>(() => {
    const id = saved(storageKey);
    return id ? { id } : null;
  });
  const [status, setStatus] = useState<Status>("Ready");
  const [problem, setProblem] = useState("");
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    stop.current = controller;
    const session = captureSession();
    const signal = AbortSignal.any([controller.signal, session.signal]);
    const active = () => !signal.aborted && isCurrentSession(session);
    const post = <T,>(body: object, transport = signal) => {
      transport.throwIfAborted();
      return request<T>("POST", url, { body, signal: AbortSignal.any([transport, AbortSignal.timeout(30000)]) });
    };
    let dispose: (() => void) | undefined;
    async function connect(prior?: string) {
      setStatus("Connecting");
      setProblem("");
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (!active() || !host.current) return;
      const term = new Terminal({
        fontSize: 13, fontFamily: "ui-monospace, monospace", cursorBlink: true, scrollback: 3000,
        screenReaderMode: true, disableStdin: true,
        theme: { background: "#10151c", foreground: "#e0e9f2", cursor: "#89e8c7", selectionBackground: "#385166" },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      const observer = new ResizeObserver(() => { if (active()) fit.fit(); });
      dispose = () => { observer.disconnect(); term.dispose(); };
      term.open(host.current);
      fit.fit();
      const size = () => ({ cols: Math.min(500, term.cols), rows: Math.min(250, term.rows) });
      // An open request may already have created a shell even when its response is lost.
      const id = prior ?? (await post<{ id: string }>({ action: "open", ...size() })).id;
      if (!active()) return;
      remember(storageKey, id);

      let cursor = 0;
      let failures = 0;
      let replay = !!prior;
      let first = true;
      let queue: ((body: TerminalWrite) => void) | undefined;
      term.onResize(() => queue?.({ action: "resize", ...size() }));
      observer.observe(host.current);
      term.onData(data => {
        if (data.length > 256 * 1024) {
          setProblem("Paste up to 256 KiB at once. Use Files for larger content.");
          return;
        }
        for (let start = 0; start < data.length;) {
          let end = Math.min(data.length, start + 4096);
          if (end < data.length && /[\uD800-\uDBFF]/.test(data.charAt(end - 1))) end--;
          queue?.({ action: "input", data: data.slice(start, end) });
          start = end;
        }
      });
      send.current = data => { term.focus(); queue?.({ action: "input", data }); };

      while (active()) {
        if (failures || navigator.onLine === false) {
          await waitToReconnect(backoff[failures - 1] ?? 0, signal, setStatus);
          if (!active()) return;
        }
        const channel = new AbortController();
        const transport = AbortSignal.any([signal, channel.signal]);
        const offline = () => channel.abort(new ApiError(0, "offline", "The computer is offline."));
        window.addEventListener("offline", offline);
        let pending = Promise.resolve();
        let tail: TerminalWrite | undefined;
        let pendingInput = 0;
        try {
          if (prior || !first) await post({ action: "resize", id, ...size() }, transport);
          while (active()) {
            transport.throwIfAborted();
            // Keep replayed escape sequences from sending terminal replies back to the shell.
            if (!queue && !replay) {
              queue = body => {
                if (transport.aborted || !active()) return;
                // Combine keystrokes waiting behind a slow request. Never change an in-flight write
                // or move input past a resize, and keep the first key responsive.
                if (body.action === "input" && tail?.action === "input" && tail.data.length + body.data.length <= 4096) {
                  tail.data += body.data;
                  return;
                }
                tail = body;
                if (body.action === "input") pendingInput++;
                pending = pending.then(async () => {
                  if (transport.aborted || !active()) return;
                  if (tail === body) tail = undefined;
                  await post({ ...body, id }, transport);
                  if (body.action === "input") {
                    pendingInput--;
                    if (active() && !transport.aborted) setProblem("");
                  }
                }).catch(error => channel.abort(error));
              };
              term.options.disableStdin = false;
              setStatus("Live");
              if (first) term.focus();
              first = false;
            }
            const chunk = await post<Output>({ action: "read", id, cursor }, transport);
            transport.throwIfAborted();
            if (!active()) return;
            if (chunk.truncated) term.writeln("\r\n[Older output omitted]");
            if (chunk.data) await new Promise<void>(resolve => term.write(Uint8Array.from(atob(chunk.data), ch => ch.charCodeAt(0)), resolve));
            cursor = chunk.cursor;
            replay = false;
            failures = 0;
            if (chunk.ended && active()) {
              remember(storageKey);
              setStatus("Ended");
              return;
            }
          }
        } catch (error) {
          if (!active()) return;
          // A failed write cancels the read. Its outcome is unknown, so drop the entire
          // old queue and resume only the output cursor, never the keystrokes.
          if (pendingInput) setProblem("Some input may not have reached the shell. Check the prompt before typing again.");
          const cause = channel.signal.reason ?? error;
          if (!transient(cause) || failures >= backoff.length) throw cause;
          failures++;
        } finally {
          window.removeEventListener("offline", offline);
          channel.abort();
          queue = undefined;
          term.options.disableStdin = true;
        }
      }
    }
    void connect(attempt.id).catch(error => {
      if (!active()) return;
      if (error instanceof ApiError && (error.status === 404 || error.status === 410)) {
        remember(storageKey);
        setProblem("This terminal is unavailable or expired. Start a new shell or use Run once.");
      } else setProblem(errorMessage(error));
      setStatus("Disconnected");
    });
    return () => {
      controller.abort();
      dispose?.();
      send.current = () => {};
    };
  }, [attempt, storageKey, url]);

  async function end() {
    const id = saved(storageKey);
    if (!id) return;
    const session = captureSession();
    stop.current?.abort();
    setClosing(true);
    try {
      await request("POST", url, { body: { action: "close", id }, signal: AbortSignal.any([session.signal, AbortSignal.timeout(30000)]) });
    } catch (err) {
      if (!isCurrentSession(session)) return;
      if (!(err instanceof ApiError && (err.status === 404 || err.status === 410))) {
        setStatus("Disconnected");
        setProblem(errorMessage(err));
        return;
      }
    } finally { setClosing(false); }
    if (!isCurrentSession(session) || saved(storageKey) !== id) return;
    remember(storageKey);
    setAttempt(null);
    setStatus("Ready");
    setProblem("");
  }
  const live = status === "Live" && !closing;
  return <section aria-label="Interactive shell" className="flex min-w-0 flex-col gap-2">
    <div className="overflow-hidden rounded-panel bg-[#10151c] text-[#e0e9f2]">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-xs">
        <span aria-hidden className={live ? "size-2 rounded-full bg-emerald-300" : "size-2 rounded-full bg-slate-500"} />
        <span role="status">{closing ? "Closing" : status}</span><span className="ml-auto font-mono">/bin/sh</span>
      </div>
      {!attempt && <div className="flex flex-col items-start gap-3 p-4">
        <strong className="font-mono text-sm text-emerald-200">$ _</strong>
        <p className="m-0 text-sm">Run interactive commands and keep your working directory between visits.</p>
        <Button size="sm" variant="primary" onClick={() => setAttempt({})}>Start shell</Button>
      </div>}
      <div ref={host} className={attempt ? "h-[clamp(260px,48dvh,720px)] min-w-0 p-2" : "hidden"} />
    </div>
    {problem && <p role="alert" className="m-0 text-sm text-danger">{problem}</p>}
    <div className="flex flex-wrap items-center gap-1">
      {live && [["Esc", "\x1b"], ["Tab", "\t"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["Ctrl+C", "\x03"]].map(([label, data]) =>
        <Button key={label} size="sm" className="max-shell:min-h-11 max-shell:min-w-11" aria-label={label === "↑" ? "Up arrow" : label === "↓" ? "Down arrow" : label} onClick={() => send.current(data!)}>{label}</Button>)}
      {!closing && (status === "Disconnected" || status === "Ended") && <Button size="sm" onClick={() => setAttempt({ id: saved(storageKey) })}>
        {saved(storageKey) ? "Reconnect" : "Start new shell"}
      </Button>}
      {attempt && saved(storageKey) && <Button className="ml-auto max-shell:min-h-11" size="sm" variant="ghost" loading={closing} onClick={end}>End shell</Button>}
    </div>
    <p className="m-0 text-xs text-subtle">The shell stays open for 10 minutes after you leave. Ending it stops running commands.</p>
  </section>;
}
