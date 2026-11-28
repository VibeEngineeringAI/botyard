import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Computer, ExecResult } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { Button, CodeBlock, Drawer, Field, Input, Pill, Select, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { oneShot } from "./oneShot.ts";

const TIMEOUTS = [10, 30, 60, 300] as const;

/** "Run a command" on one computer through POST /api/computers/:id/exec. */
export function ExecDrawer({ computer, open, onClose }: { computer: Computer; open: boolean; onClose: () => void }) {
  return (
    <Drawer open={open} onClose={onClose} title={`Run a command on ${computer.name}`} className="shell:w-[min(560px,100vw)]">
      {open && <ExecForm computer={computer} />}
    </Drawer>
  );
}

interface Ran {
  command: string;
  result: ExecResult;
}

export function ExecForm({ computer }: { computer: Computer }) {
  const [command, setCommand] = useState("");
  const [timeout, setTimeoutSec] = useState<number>(60);
  const [ran, setRan] = useState<Ran | null>(null);
  const exec = useMutation({
    ...oneShot,
    mutationFn: (c: string) => api.computers.exec(computer.id, { command: c, timeoutMs: timeout * 1000 }),
    onSuccess: (result, c) => setRan({ command: c, result }),
  });
  // Closing the drawer unmounts this form but cannot recall a command already sent.
  const toast = useToast();
  const pending = useRef(false);
  pending.current = exec.isPending;
  useEffect(
    () => () => {
      if (pending.current) toast.show(`The command was already sent to ${computer.name}, so it may still run. Its output will not be shown.`, "info");
    },
    [toast, computer.name],
  );
  return (
    <div className="flex flex-col gap-4 p-4">
      <p className="m-0 text-[13px] text-subtle">
        Runs once with a short lease, as the bot's user, and returns when it exits. The computer boots first if it is stopped.
      </p>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (command.trim()) exec.mutate(command.trim());
        }}
      >
        <Field label="Command">
          {({ id }) => (
            <Input id={id} className="font-mono" autoComplete="off" spellCheck={false} placeholder="uname -a" value={command} onChange={(e) => setCommand(e.target.value)} />
          )}
        </Field>
        <div className="flex items-end gap-3">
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
            <Button type="submit" variant="primary" loading={exec.isPending} disabled={!command.trim()}>
              Run
            </Button>
          </ActionHint>
        </div>
      </form>
      {exec.error && (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {errorMessage(exec.error)}
        </p>
      )}
      {ran && <ExecOutput command={ran.command} result={ran.result} />}
    </div>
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
