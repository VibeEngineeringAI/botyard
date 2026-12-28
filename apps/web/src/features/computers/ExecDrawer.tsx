import { TerminalPanel } from "./InteractiveTerminal.tsx";
import { useViewer } from "../../lib/viewer.tsx";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Computer, ExecResult } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { duration, shortDuration } from "../../lib/format.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { CopyButton } from "../../ui/CopyButton.tsx";
import { Button, CodeBlock, Drawer, Field, Icon, Pill, Select, Spinner, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { cancelCommand, clearHistory, getDraft, runCommand, setDraft, useExecHistory, useSessionScope, type ExecEntry } from "./execSessions.ts";
import { useNow } from "./time.ts";

const TIMEOUTS = [10, 30, 60, 300] as const;

export function WorkspaceTerminal({ computer, inline }: { computer: Computer; inline?: boolean }) {
  const { isAdmin } = useViewer();
  const form = <ExecForm computer={computer} inline={inline} />;
  return isAdmin ? <TerminalPanel computer={computer} inline={inline}>{form}</TerminalPanel> : form;
}

/** "Run a command" on one computer through POST /api/computers/:id/exec. */
export function ExecDrawer({ computer, open, onClose }: { computer: Computer; open: boolean; onClose: () => void }) {
  return (
    <Drawer open={open} onClose={onClose} title={`Run a command on ${computer.name}`} className="shell:w-[min(640px,100vw)]">
      {open && <WorkspaceTerminal key={computer.id} computer={computer} />}
    </Drawer>
  );
}

const suggestions = [
  { label: "List files", command: "ls -lah" },
  { label: "Disk space", command: "df -h" },
  { label: "System info", command: "uname -a" },
];

/** Newest-first unique consecutive commands for keyboard recall. */
function recallList(history: readonly ExecEntry[]): string[] {
  const list: string[] = [];
  for (const entry of history) {
    if (list[list.length - 1] !== entry.command) list.push(entry.command);
  }
  return list;
}

function isOnFirstLine(value: string, pos: number): boolean {
  return !value.slice(0, pos).includes("\n");
}

function isOnLastLine(value: string, pos: number): boolean {
  return !value.slice(pos).includes("\n");
}

function firstLineEnd(value: string): number {
  const nl = value.indexOf("\n");
  return nl === -1 ? value.length : nl;
}

function combinedOutputText(result: ExecResult): string {
  if (result.stdout && result.stderr) {
    return result.stdout.endsWith("\n") ? `${result.stdout}${result.stderr}` : `${result.stdout}\n${result.stderr}`;
  }
  return result.stdout || result.stderr;
}

interface ExecFormProps {
  computer: Computer;
  inline?: boolean;
}

/**
 * The form and this sign-in session's history for one computer. History and the
 * unsent command survive closing the drawer, but not a sign-out or a switch of
 * account or server (see execSessions.ts).
 */
export function ExecForm({ computer, inline }: ExecFormProps) {
  // A new session remounts the form, so a command typed before signing out is not left on screen.
  return <SessionExecForm key={useSessionScope()} computer={computer} inline={inline} />;
}

function SessionExecForm({ computer, inline }: ExecFormProps) {
  const baseId = useId();
  const inputId = `${baseId}-cmd`;
  const hintId = `${baseId}-hint`;
  const timeoutId = `${baseId}-timeout`;
  const historyHeadingId = `${baseId}-history`;

  const input = useRef<HTMLTextAreaElement>(null);
  const pendingSelection = useRef<number | null>(null);
  const [selectionTick, setSelectionTick] = useState(0);

  const history = useExecHistory(computer.id);
  const recallCommands = useMemo(() => recallList(history), [history]);
  const [command, setCommandState] = useState(() => getDraft(computer.id));
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [stashedDraft, setStashedDraft] = useState("");
  const [timeout, setTimeoutSec] = useState<number>(60);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = history.find((e) => e.id === selectedId) ?? history[0];
  const toast = useToast();
  const shown = useRef(false);
  const hasRunning = useRef(false);
  hasRunning.current = history.some((e) => e.status === "running");

  useLayoutEffect(() => {
    if (pendingSelection.current === null || !input.current) return;
    const pos = pendingSelection.current;
    pendingSelection.current = null;
    input.current.setSelectionRange(pos, pos);
  }, [command, selectionTick]);

  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
      if (hasRunning.current) {
        const where = inline ? "Return to Terminal" : "Reopen this drawer";
        toast.show(`The command was already sent to ${computer.name}, so it may still run. ${where} to see its output.`, "info");
      }
    };
  }, [toast, computer.name, inline]);

  const setCommand = (v: string) => {
    setCommandState(v);
    setDraft(computer.id, v);
  };

  const updateDraft = (v: string, caret?: number) => {
    setCommand(v);
    setHistoryIndex(-1);
    setStashedDraft("");
    if (caret !== undefined) {
      pendingSelection.current = caret;
      setSelectionTick((n) => n + 1);
    }
  };

  const applyRecalled = (nextIndex: number, nextValue: string, caret: number) => {
    pendingSelection.current = caret;
    setSelectionTick((n) => n + 1);
    setHistoryIndex(nextIndex);
    setCommand(nextValue);
  };

  const run = (c: string, timeoutMs = timeout * 1000) =>
    setSelectedId(
      runCommand(computer.id, c, timeoutMs, {
        onSettled: (outcome) => {
          if (shown.current) return;
          if (outcome.kind === "failed") {
            toast.error(`“${c}” did not run on ${computer.name}. ${outcome.error}`);
            return;
          }
          const { result } = outcome;
          const ended = result.timedOut ? "timed out" : result.exitCode === null ? "was killed by a signal" : `exited with code ${result.exitCode}`;
          if (result.exitCode === 0 && !result.timedOut) toast.success(`“${c}” on ${computer.name} ${ended}.`);
          else toast.error(`“${c}” on ${computer.name} ${ended}.`);
        },
      }),
    );

  const submit = () => {
    const trimmed = command.trim();
    if (!trimmed) return;
    run(trimmed);
    setHistoryIndex(-1);
    setStashedDraft("");
    if (inline) setCommand("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
      return;
    }
    if (inline && e.key === "Escape" && historyIndex >= 0) {
      e.preventDefault();
      const restored = stashedDraft;
      setStashedDraft("");
      applyRecalled(-1, restored, restored.length);
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const el = e.currentTarget;
    if (el.selectionStart !== el.selectionEnd) return;

    if (e.key === "ArrowUp") {
      if (!isOnFirstLine(command, el.selectionStart) || recallCommands.length === 0) return;
      e.preventDefault();
      if (historyIndex === -1) {
        const startIndex = command === recallCommands[0] && recallCommands.length > 1 ? 1 : 0;
        const nextCmd = recallCommands[startIndex]!;
        setStashedDraft(command);
        applyRecalled(startIndex, nextCmd, firstLineEnd(nextCmd));
      } else {
        const clamped = Math.min(historyIndex, recallCommands.length - 1);
        if (clamped + 1 < recallCommands.length) {
          const nextIndex = clamped + 1;
          const nextCmd = recallCommands[nextIndex]!;
          applyRecalled(nextIndex, nextCmd, firstLineEnd(nextCmd));
        }
      }
      return;
    }

    if (e.key === "ArrowDown") {
      if (historyIndex === -1 || !isOnLastLine(command, el.selectionEnd)) return;
      e.preventDefault();
      const nextIndex = Math.min(historyIndex, recallCommands.length) - 1;
      if (nextIndex < 0 || (nextIndex === 0 && recallCommands[0] === stashedDraft)) {
        const restored = stashedDraft;
        setStashedDraft("");
        applyRecalled(-1, restored, restored.length);
      } else {
        const nextCmd = recallCommands[nextIndex]!;
        applyRecalled(nextIndex, nextCmd, nextCmd.length);
      }
    }
  };

  const handleEdit = (value: string) => {
    updateDraft(value, value.length);
    input.current?.focus();
  };

  const handleClearHistory = () => {
    clearHistory(computer.id);
    setSelectedId(null);
    setHistoryIndex(-1);
    setStashedDraft("");
  };

  const activeHistoryPos = historyIndex >= 0 && historyIndex < recallCommands.length ? historyIndex + 1 : null;

  return (
    <div className={cn("flex min-w-0 flex-col", inline ? "gap-3" : "gap-4 p-4")}>
      {inline ? (
        <>
          <form
            className="flex min-w-0 flex-col overflow-hidden rounded-panel border border-line bg-surface"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Icon.Terminal size={14} className="shrink-0 text-accent" />
                <span className="truncate font-mono text-[12px] font-medium text-ink">{computer.name}</span>
              </div>
              <span className="shrink-0 rounded-full border border-line bg-sunken px-2 py-0.5 text-[11px] font-medium text-subtle">
                Fresh shell per run
              </span>
            </div>
            <div className="flex min-w-0 items-start gap-2 bg-sunken px-3 py-2.5 focus-within:ring-1 focus-within:ring-inset focus-within:ring-accent">
              <label htmlFor={inputId} className="sr-only">
                Command
              </label>
              <span aria-hidden="true" className="select-none pt-px font-mono text-[13px] font-semibold leading-[1.55] text-accent">
                $
              </span>
              <textarea
                ref={input}
                id={inputId}
                aria-describedby={hintId}
                rows={3}
                className="min-h-20 w-full resize-y border-0 bg-transparent p-0 font-mono text-[13px] leading-[1.55] text-ink placeholder:text-subtle focus-visible:outline-none max-shell:text-base"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="uname -a"
                value={command}
                onChange={(e) => updateDraft(e.target.value)}
                onKeyDown={handleKeyDown}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface px-3 py-2">
              <div className="flex items-center gap-2">
                <label htmlFor={timeoutId} className="whitespace-nowrap text-[12px] text-subtle">
                  Time limit
                </label>
                <Select id={timeoutId} className="w-[132px]" value={timeout} onChange={(e) => setTimeoutSec(Number(e.target.value))}>
                  {TIMEOUTS.map((t) => (
                    <option key={t} value={t}>
                      {t < 60 ? `${t} seconds` : `${t / 60} minute${t === 60 ? "" : "s"}`}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="flex items-center gap-2">
                {activeHistoryPos !== null ? (
                  <span className="font-mono text-[11px] text-accent">
                    History {activeHistoryPos}/{recallCommands.length}
                  </span>
                ) : (
                  <span className="hidden text-[11px] text-subtle shell:inline">
                    {recallCommands.length > 0 ? "↑↓ history · " : ""}Ctrl/⌘ + Enter
                  </span>
                )}
                <ActionHint reason={!command.trim() && "Enter a command"}>
                  <Button type="submit" size="sm" variant="primary" disabled={!command.trim()}>
                    Run
                  </Button>
                </ActionHint>
              </div>
            </div>
          </form>
          <p id={hintId} className="m-0 text-[12px] leading-[1.45] text-subtle">
            Each run starts a fresh non-interactive shell as the bot’s user. The working directory and shell variables do not carry over between runs. Run related commands together.
          </p>
          {!command && history.length === 0 && (
            <div role="group" aria-label="Command suggestions" className="flex flex-wrap gap-1.5">
              {suggestions.map((item) => (
                <button
                  key={item.command}
                  type="button"
                  title={item.command}
                  className="cursor-pointer rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-subtle hover:border-accent hover:text-accent touch-target"
                  onClick={() => handleEdit(item.command)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <p className="m-0 text-[13px] text-subtle">
            Each run starts a fresh shell as the bot’s user. The working directory and shell variables do not carry over between runs. The computer boots first if it is stopped.
          </p>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <Field
              label="Command"
              hint={
                recallCommands.length > 0
                  ? "Several lines run as one shell script. Press ⌘ Enter or Ctrl Enter to run, or ↑/↓ to recall history."
                  : "Several lines run as one shell script. Press ⌘ Enter or Ctrl Enter to run."
              }
            >
              {({ id, describedBy }) => (
                <Textarea
                  ref={input}
                  id={id}
                  aria-describedby={describedBy}
                  rows={3}
                  className="font-mono text-[13px]"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder="uname -a"
                  value={command}
                  onChange={(e) => updateDraft(e.target.value)}
                  onKeyDown={handleKeyDown}
                />
              )}
            </Field>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <Field label="Time limit" className="w-[160px]">
                {({ id }) => (
                  <Select id={id} value={timeout} onChange={(e) => setTimeoutSec(Number(e.target.value))}>
                    {TIMEOUTS.map((t) => (
                      <option key={t} value={t}>
                        {t < 60 ? `${t} seconds` : `${t / 60} minute${t === 60 ? "" : "s"}`}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <ActionHint reason={!command.trim() && "Enter a command"}>
                <Button type="submit" variant="primary" disabled={!command.trim()}>
                  Run
                </Button>
              </ActionHint>
            </div>
          </form>
        </>
      )}
      {selected && <EntryView entry={selected} onRerun={() => run(selected.command, selected.timeoutMs)} onEdit={() => handleEdit(selected.command)} />}
      {history.length > 1 && (
        <section aria-labelledby={historyHeadingId} className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <h3 id={historyHeadingId} className="m-0 label-caps">
              This session
            </h3>
            <Button size="sm" variant="ghost" onClick={handleClearHistory}>
              Clear
            </Button>
          </div>
          <ol className="m-0 flex list-none flex-col gap-0.5 rounded-panel border border-line bg-surface p-1">
            {history.map((e) => {
              const lines = e.command.split("\n");
              const extraLines = lines.length - 1;
              return (
                <li key={e.id}>
                  <button
                    type="button"
                    aria-current={e.id === selected?.id || undefined}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-left font-mono text-[12px] hover:bg-sunken",
                      e.id === selected?.id && "bg-sunken",
                    )}
                    onClick={() => setSelectedId(e.id)}
                  >
                    <LocalTime at={e.startedAt} className="w-[72px] shrink-0 text-subtle" />
                    <span className="min-w-0 flex-1 truncate text-ink">
                      <span aria-hidden="true" className="text-accent">$ </span>
                      {lines[0]}
                    </span>
                    {extraLines > 0 && (
                      <span className="shrink-0 text-[11px] text-subtle">+{extraLines}</span>
                    )}
                    <span className={cn("shrink-0", entryToneClass(e))}>{entryStatus(e)}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </div>
  );
}

function entryToneClass(e: ExecEntry): string {
  if (e.status === "running") return "text-busy";
  if (e.status === "failed" || (e.status === "done" && (e.result!.exitCode !== 0 || e.result!.timedOut))) return "text-danger";
  return "text-subtle";
}

/** Short status for the history list. Lowercase so it never reads as the output's own pills. */
function entryStatus(e: ExecEntry): string {
  switch (e.status) {
    case "running":
      return "running";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "not run";
    case "done":
      return e.result!.timedOut ? "timed out" : e.result!.exitCode === null ? "signal" : `exit ${e.result!.exitCode}`;
  }
}

function EntryView({ entry, onRerun, onEdit }: { entry: ExecEntry; onRerun: () => void; onEdit: () => void }) {
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" onClick={onRerun}>
        Run again
      </Button>
      <Button size="sm" variant="ghost" onClick={onEdit}>
        Edit command
      </Button>
    </div>
  );
  if (entry.status === "running") return <RunningView entry={entry} />;
  const elapsedMs = entry.finishedAt !== undefined ? Math.max(0, entry.finishedAt - entry.startedAt) : undefined;
  return (
    <div className="flex flex-col gap-2">
      {entry.status === "done" && <ExecOutput command={entry.command} result={entry.result!} durationMs={elapsedMs} />}
      {entry.status === "failed" && (
        <div className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-3">
          <div className="flex min-w-0 items-start gap-1.5 font-mono text-[12px]">
            <span aria-hidden="true" className="select-none text-accent">$</span>
            <span className="min-w-0 whitespace-pre-wrap break-words text-subtle">{entry.command}</span>
          </div>
          <p role="alert" className="m-0 text-[13px] text-danger">
            {entry.error}
          </p>
        </div>
      )}
      {entry.status === "cancelled" && (
        <div className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-3">
          <div className="flex min-w-0 items-start gap-1.5 font-mono text-[12px]">
            <span aria-hidden="true" className="select-none text-accent">$</span>
            <span className="min-w-0 whitespace-pre-wrap break-words text-subtle">{entry.command}</span>
          </div>
          <p className="m-0 text-[13px] text-subtle">
            Cancelled. The computer was asked to stop the command; one that ignores the request can keep running until it exits or reaches its time limit. Its output is not shown.
          </p>
        </div>
      )}
      {actions}
    </div>
  );
}

function RunningView({ entry }: { entry: ExecEntry }) {
  const now = useNow(true);
  return (
    <section aria-label="Running command" className="flex flex-col gap-2 rounded-panel border border-line bg-surface px-3 py-2.5">
      <div className="flex min-w-0 items-start gap-1.5 font-mono text-[12px]">
        <span aria-hidden="true" className="select-none text-accent">$</span>
        <span className="min-w-0 whitespace-pre-wrap break-words text-subtle">{entry.command}</span>
      </div>
      <div className="flex items-center gap-2 text-[13px]">
        <Spinner />
        <span>
          Running · <span className="font-mono">{duration(now - entry.startedAt)}</span> of {Math.round(entry.timeoutMs / 1000)}s limit
        </span>
        <Button size="sm" variant="danger" className="ml-auto" onClick={() => cancelCommand(entry.id)}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

export function ExecOutput({ command, result, durationMs }: { command: string; result: ExecResult; durationMs?: number }) {
  const hasStdout = result.stdout.length > 0;
  const hasStderr = result.stderr.length > 0;
  const copyAll = combinedOutputText(result);
  const showStdout = hasStdout || !hasStderr;
  return (
    <section aria-label="Command output" className="overflow-hidden rounded-panel border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface px-3 py-2">
        <div className="flex min-w-0 flex-1 items-start gap-1.5 font-mono text-[12px]">
          <span aria-hidden="true" className="select-none text-accent">$</span>
          <span className="min-w-0 whitespace-pre-wrap break-words text-ink">{command}</span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {result.exitCode !== 0 && (
            <Pill tone="danger" dot mono>
              {result.exitCode === null ? (result.timedOut ? "no exit code" : "killed by a signal") : `exit ${result.exitCode}`}
            </Pill>
          )}
          {result.timedOut && (
            <Pill tone="danger" dot>
              Timed out
            </Pill>
          )}
          {durationMs !== undefined && <span className="font-mono text-[11px] text-subtle">{shortDuration(durationMs)}</span>}
          {copyAll && (
            <CopyButton variant="ghost" value={copyAll} label="output" className="h-6 px-1.5 text-[12px]">
              Copy output
            </CopyButton>
          )}
        </div>
      </div>
      {showStdout && (
        <div>
          {(hasStdout || hasStderr) && (
            <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1">
              <p className="m-0 label-caps">stdout</p>
              {hasStdout && hasStderr && (
                <CopyButton variant="ghost" value={result.stdout} label="standard output" className="h-6 px-1.5 text-[12px]">
                  Copy
                </CopyButton>
              )}
            </div>
          )}
          <CodeBlock label="Standard output" className="max-h-[40dvh] overflow-y-auto">
            {hasStdout ? result.stdout : <span className="text-subtle">(no output)</span>}
          </CodeBlock>
        </div>
      )}
      {hasStderr && (
        <div className={cn(showStdout && "border-t border-line")}>
          <div className="flex items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1">
            <p className="m-0 label-caps text-danger">stderr</p>
            {hasStdout && (
              <CopyButton variant="ghost" value={result.stderr} label="standard error" className="h-6 px-1.5 text-[12px]">
                Copy
              </CopyButton>
            )}
          </div>
          <CodeBlock label="Standard error" className="max-h-[30dvh] overflow-y-auto text-danger">
            {result.stderr}
          </CodeBlock>
        </div>
      )}
    </section>
  );
}
