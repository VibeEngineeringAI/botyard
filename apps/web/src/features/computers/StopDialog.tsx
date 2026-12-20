import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Computer, CoordinatorPolicy } from "@botyard/core";
import { ApiError, api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Checkbox, Dialog, useToast } from "../../ui/index.ts";
import { holderView, type ConversationRef } from "./model.ts";
import { oneShot } from "./oneShot.ts";
import { policyChangedNotice, StopShortfall, stopVerdict } from "./stopOutcome.ts";

interface Attempt {
  controller: AbortController;
  /** Whether the stop request itself left (the policy check may come first). */
  sent: boolean;
  settled: boolean;
}
interface Press {
  force: boolean;
  snapshot: boolean;
  /** The box still shows the policy's default, so the policy is read again first. */
  fromPolicy: boolean;
  attempt: Attempt;
}
type StopResult =
  | { kind: "stopped" }
  | { kind: "already"; message: string }
  /** `refused`: the coordinator refused the sent stop; otherwise it was never sent. */
  | { kind: "policy-changed"; snapshotOnShutdown: boolean; refused: boolean };

const isLeased = (err: unknown) => err instanceof ApiError && err.code === "leased";

/**
 * Confirms a stop. The first attempt never forces; if the server answers that
 * the computer is leased, the dialog explains who holds it and offers a forced
 * stop to those who may force it (the bot's creator or an admin).
 *
 * Each press sends one request at once (see `oneShot`): offline it fails and
 * says so, and nothing is kept to send later. Cancel while a request is on its
 * way cannot recall it, so the dialog says the computer may still stop.
 *
 * While the snapshot box still shows the policy's default, each press first
 * reads the policy again; if it changed elsewhere, the box follows it and
 * nothing is sent until the user presses again. "Stopped" is said only when the
 * answer shows the computer stopped, with a snapshot when one was asked for.
 */
export function StopDialog({
  computer,
  defaultSnapshot,
  conversations,
  mayForce,
  open,
  onClose,
}: {
  computer: Computer;
  defaultSnapshot: boolean;
  conversations: ReadonlyMap<string, ConversationRef>;
  /** Force-stopping needs the bot's creator or an admin (403 `not_owner` otherwise). */
  mayForce: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  const [snapshot, setSnapshot] = useState(defaultSnapshot);
  // Once the user ticks or unticks the box, the choice is theirs, not the policy's.
  const [chosen, setChosen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [leased, setLeased] = useState<string | null>(null);
  const current = useRef<Attempt | null>(null);
  // The snapshot the computer had when the dialog opened, to tell a new one from it.
  const [priorSnapshotKey] = useState(computer.lastSnapshot?.key);
  // Effects that outlive the dialog: the request may finish after it closed.
  const stop = useMutation({
    ...oneShot,
    // The options are fixed at the press; the checkbox may change while the request is out.
    mutationFn: async ({ force, snapshot, fromPolicy, attempt }: Press): Promise<StopResult> => {
      const { signal } = attempt.controller;
      if (fromPolicy) {
        const policy = await api.coordinator.policy({ signal });
        // Refetched rather than written: this answer may be older than one already cached.
        void client.invalidateQueries({ queryKey: qk.computers.policy });
        signal.throwIfAborted();
        if (policy.snapshotOnShutdown !== snapshot) return { kind: "policy-changed", snapshotOnShutdown: policy.snapshotOnShutdown, refused: false };
      }
      signal.throwIfAborted();
      attempt.sent = true;
      let c;
      try {
        // A default taken from the policy is also checked by the coordinator when it
        // accepts the stop, closing the gap between the read above and the stop.
        c = await api.computers.stop(computer.id, { force, snapshot, ...(fromPolicy && { expect: { snapshotOnShutdown: snapshot } }) });
      } catch (err) {
        // Refused before anything was stopped; the policy is a yes/no, so it is now the other one.
        if (err instanceof ApiError && err.code === "policy_changed") {
          void client.invalidateQueries({ queryKey: qk.computers.policy });
          return { kind: "policy-changed", snapshotOnShutdown: !snapshot, refused: true };
        }
        throw err;
      }
      // `outcome` describes this request, not the computer, so it is not cached.
      const { outcome: _outcome, ...stored } = c;
      client.setQueryData(qk.computers.detail(c.id), stored);
      const verdict = stopVerdict(c, snapshot, priorSnapshotKey);
      if (verdict.kind === "shortfall") throw new StopShortfall(verdict.message);
      return verdict.kind === "already" ? { kind: "already", message: verdict.message } : { kind: "stopped" };
    },
    onSuccess: (r, { attempt }) => {
      if (r.kind === "stopped") toast.success(`${computer.name} stopped.`);
      else if (r.kind === "already") toast.show(r.message, "info");
      // A refusal the dialog no longer shows (it was closed after the stop was sent).
      else if (r.refused && current.current !== attempt) toast.error(`${computer.name} was not stopped: the snapshot policy changed.`);
    },
    onError: (err, { attempt }) => {
      // The dialog shows its own errors; one closed or unmounted meanwhile cannot,
      // so toast any error of a sent stop here (never an aborted pre-send check).
      if (attempt.sent && (attempt.controller.signal.aborted || current.current !== attempt)) {
        toast.error(errorMessage(err));
      }
    },
    onSettled: (_r, _e, { attempt }) => {
      attempt.settled = true;
      void client.invalidateQueries({ queryKey: qk.computers.all });
    },
  });
  // Effects on the dialog itself run only while it still shows this attempt:
  // reset() and unmounting detach it, so a dismissed attempt changes nothing here.
  const press = (force: boolean) => {
    // A second press before the button shows it is busy would start a second attempt
    // that Cancel could no longer reach.
    if (current.current && !current.current.settled) return;
    const attempt: Attempt = { controller: new AbortController(), sent: false, settled: false };
    current.current = attempt;
    setNotice(null);
    stop.mutate(
      { force, snapshot, fromPolicy: !chosen, attempt },
      {
        onSuccess: (r) => {
          if (r.kind !== "policy-changed") return finish();
          setSnapshot(r.snapshotOnShutdown);
          setNotice(policyChangedNotice(r.snapshotOnShutdown, r.refused));
        },
        onError: (err) => {
          if (isLeased(err)) setLeased(err.message);
        },
      },
    );
  };
  /** Aborts any preflight check not yet sent. Returns whether the stop request already left. */
  const cancel = () => {
    const attempt = current.current;
    current.current = null;
    attempt?.controller.abort();
    return !!attempt?.sent;
  };
  // Closing or leaving the page cancels the same way.
  useEffect(() => {
    if (!open) cancel();
    return () => void cancel();
  }, [open]);
  const finish = () => {
    current.current = null;
    setLeased(null);
    stop.reset();
    onClose();
  };
  const close = () => {
    const sent = cancel();
    if (stop.isPending && sent) toast.show(`The stop request for ${computer.name} was already sent, so it may still stop.`, "info");
    else if (stop.isPending) toast.show(`Cancelled. ${computer.name} was not stopped.`, "info");
    setLeased(null);
    stop.reset();
    onClose();
  };
  const holders = computer.leases.map((l) => holderView(l.holder, conversations));
  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Stop ${computer.name}?`}
      description="Anything running on it ends. Its disk is kept on this host either way."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          {leased ? (
            mayForce && (
              <Button variant="danger" loading={stop.isPending} onClick={() => press(true)}>
                Force stop
              </Button>
            )
          ) : (
            <Button variant="primary" loading={stop.isPending} onClick={() => press(false)}>
              Stop
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Checkbox
          label="Save a snapshot first"
          description="Copies the disk to object storage so the next boot, on any host, starts from it."
          checked={snapshot}
          onChange={(e) => (setSnapshot(e.target.checked), setChosen(true), setNotice(null))}
        />
        {notice && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {notice}
          </p>
        )}
        {leased && (
          <div role="alert" className="flex flex-col gap-1 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px]">
            <strong className="font-semibold text-danger">It is in use.</strong>
            <span>
              {holders.length && !holders.every((h) => h.kind === "In use")
                ? `Held by ${holders.map((h) => (h.detail ? `${h.kind.toLowerCase()} “${h.detail}”` : h.kind.toLowerCase())).join(", ")}.`
                : "Someone is using it right now."}{" "}
              {mayForce
                ? "A forced stop ends those leases; the work in them fails."
                : "Try again when it's free. Only the bot's creator or an admin can force it to stop."}
            </span>
          </div>
        )}
        {/* The latest attempt's error, also when a Force stop fails after "in use". */}
        {stop.error && !isLeased(stop.error) && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(stop.error)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
