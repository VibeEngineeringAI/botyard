import { useEffect, useRef, useState } from "react";
import type { Computer, ExecResult } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { duration } from "../../lib/format.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { Button, CodeBlock, Drawer, Field, Pill, Select, Spinner, Textarea, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { cancelCommand, clearHistory, getDraft, runCommand, setDraft, useExecHistory, useSessionScope, type ExecEntry } from "./execSessions.ts";
import { useNow } from "./time.ts";

const TIMEOUTS = [10, 30, 60, 300] as const;

/** "Run a command" on one computer through POST /api/computers/:id/exec. */
export function ExecDrawer({ computer, open, onClose }: { computer: Computer; open: boolean; onClose: () => void }) {
  return (
    <Drawer open={open} onClose={onClose} title={`Run a command on ${computer.name}`} className="shell:w-[min(640px,100vw)]">
      {open && <ExecForm computer={computer} />}
    </Drawer>
  );
}

const suggestions = [
  { label: "List files", command: "ls -lah" },
  { label: "Disk space", command: "df -h" },
  { label: "System info", command: "uname -a" },
];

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
  const input = useRef<HTMLTextAreaElement>(null);
  const history = useExecHistory(computer.id);
  const [command, setCommandState] = useState(() => getDraft(computer.id));
  const [timeout, setTimeoutSec] = useState<number>(60);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = history.find((e) => e.id === selectedId) ?? history[0];
  const toast = useToast();
  const shown = useRef(false);
  const hasRunning = useRef(false);
  hasRunning.current = history.some((e) => e.status === "running");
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
    if (command.trim()) run(command.trim());
  };
  return (
    <div className={cn("flex min-w-0 flex-col gap-4", inline ? "p-1" : "p-4")}>
      <p className="m-0 text-[13px] text-subtle">
        {inline
          ? "Each run starts a new shell as the bot’s user. Commands and output stay in this session."
          : "Runs once as the bot's user, and returns when it exits. The computer boots first if it is stopped."}
      </p>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Command" hint="Several lines run as one shell script. Press ⌘ Enter or Ctrl Enter to run.">
          {({ id, describedBy }) => (
            <Textarea
              ref={input}
              id={id}
              aria-describedby={describedBy}
              rows={3}
              className={cn("font-mono text-[13px]", inline && "min-h-28 max-shell:text-base")}
              autoComplete="off"
              spellCheck={false}
              placeholder="uname -a"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
          )}
        </Field>
        {inline && !command && (
          <div role="group" aria-label="Command suggestions" className="flex flex-wrap gap-1.5">
            {suggestions.map((item) => (
              <button
                key={item.command}
                type="button"
                title={item.command}
                className="cursor-pointer rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-subtle hover:border-accent hover:text-accent touch-target"
                onClick={() => {
                  setCommand(item.command);
                  input.current?.focus();
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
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
      {selected && <EntryView entry={selected} onRerun={() => run(selected.command, selected.timeoutMs)} onEdit={() => setCommand(selected.command)} />}
      {history.length > 1 && (
        <section aria-labelledby="exec-history-h" className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <h3 id="exec-history-h" className="m-0 label-caps">
              This session
            </h3>
            <Button size="sm" variant="ghost" onClick={() => (clearHistory(computer.id), setSelectedId(null))}>
              Clear
            </Button>
          </div>
          <ol className="m-0 flex list-none flex-col p-0">
            {history.map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  aria-current={e.id === selected?.id || undefined}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left font-mono text-[12px] hover:bg-sunken",
                    e.id === selected?.id && "bg-sunken",
                  )}
                  onClick={() => setSelectedId(e.id)}
                >
                  <LocalTime at={e.startedAt} className="w-[72px] shrink-0 text-subtle" />
                  <span className="min-w-0 flex-1 truncate">$ {e.command.split("\n")[0]}</span>
                  <span className={cn("shrink-0", entryTone(e) === "danger" ? "text-danger" : "text-subtle")}>{entryStatus(e)}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

function entryTone(e: ExecEntry): "danger" | "neutral" {
  return e.status === "failed" || (e.status === "done" && (e.result!.exitCode !== 0 || e.result!.timedOut)) ? "danger" : "neutral";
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
    <div className="flex gap-2">
      <Button size="sm" onClick={onRerun}>
        Run again
      </Button>
      <Button size="sm" variant="ghost" onClick={onEdit}>
        Edit command
      </Button>
    </div>
  );
  if (entry.status === "running") return <RunningView entry={entry} />;
  return (
    <div className="flex flex-col gap-2">
      {entry.status === "done" && <ExecOutput command={entry.command} result={entry.result!} />}
      {entry.status === "failed" && (
        <>
          <span className="min-w-0 truncate font-mono text-[12px] text-subtle">$ {entry.command}</span>
          <p role="alert" className="m-0 text-[13px] text-danger">
            {entry.error}
          </p>
        </>
      )}
      {entry.status === "cancelled" && (
        <>
          <span className="min-w-0 truncate font-mono text-[12px] text-subtle">$ {entry.command}</span>
          <p className="m-0 text-[13px] text-subtle">
            Cancelled. The computer was asked to stop the command; one that ignores the request can keep running until it exits or reaches its time limit. Its output is not shown.
          </p>
        </>
      )}
      {actions}
    </div>
  );
}

function RunningView({ entry }: { entry: ExecEntry }) {
  const now = useNow(true);
  return (
    <section aria-label="Running command" className="flex flex-col gap-2 rounded-panel border border-line px-3 py-2.5">
      <span className="min-w-0 truncate font-mono text-[12px] text-subtle">$ {entry.command}</span>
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

export function ExecOutput({ command, result }: { command: string; result: ExecResult }) {
  return (
    <section aria-label="Command output" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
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
        <span className="min-w-0 truncate font-mono text-[12px] text-subtle">$ {command}</span>
      </div>
      <div className="overflow-hidden rounded-panel border border-line">
        <p className="m-0 border-b border-line bg-surface px-3 py-1.5 label-caps">stdout</p>
        <CodeBlock label="Standard output" className="max-h-[40dvh] overflow-y-auto">
          {result.stdout || <span className="text-subtle">(empty)</span>}
        </CodeBlock>
        <p className="m-0 border-y border-line bg-surface px-3 py-1.5 label-caps">stderr</p>
        <CodeBlock label="Standard error" className={result.stderr ? "max-h-[30dvh] overflow-y-auto text-danger" : ""}>
          {result.stderr || <span className="text-subtle">(empty)</span>}
        </CodeBlock>
      </div>
    </section>
  );
}
