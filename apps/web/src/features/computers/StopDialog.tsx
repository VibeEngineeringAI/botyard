import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Computer, CoordinatorPolicy } from "@botyard/core";
import { ApiError, api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Checkbox, Dialog, useToast } from "../../ui/index.ts";
import { holderView, type ConversationRef } from "./model.ts";
import { oneShot } from "./oneShot.ts";
import { snapshotDefaultChangedNotice, StopShortfall, stopShortfall } from "./stopOutcome.ts";

interface Attempt {
  cancelled: boolean;
  /** Whether the stop request itself left (the policy check may come first). */
  sent: boolean;
}
interface Press {
  force: boolean;
  snapshot: boolean;
  /** The box still shows the policy's default, so the policy is read again first. */
  fromPolicy: boolean;
  attempt: Attempt;
}
type StopResult = { kind: "stopped" } | { kind: "policy-changed"; snapshotOnShutdown: boolean };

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
  // Effects that outlive the dialog: the request may finish after it closed.
  const stop = useMutation({
    ...oneShot,
    // The options are fixed at the press; the checkbox may change while the request is out.
    mutationFn: async ({ force, snapshot, fromPolicy, attempt }: Press): Promise<StopResult> => {
      if (fromPolicy) {
        const policy = await api.coordinator.policy();
        client.setQueryData<CoordinatorPolicy>(qk.computers.policy, policy);
        if (attempt.cancelled) throw new DOMException("Cancelled.", "AbortError");
        if (policy.snapshotOnShutdown !== snapshot) return { kind: "policy-changed", snapshotOnShutdown: policy.snapshotOnShutdown };
      }
      if (attempt.cancelled) throw new DOMException("Cancelled.", "AbortError");
      attempt.sent = true;
      const c = await api.computers.stop(computer.id, { force, snapshot });
      client.setQueryData(qk.computers.detail(c.id), c);
      const shortfall = stopShortfall(c, snapshot);
      if (shortfall) throw new StopShortfall(shortfall);
      return { kind: "stopped" };
    },
    onSuccess: (r) => {
      if (r.kind === "stopped") toast.success(`${computer.name} stopped.`);
    },
    onError: (err, { attempt }) => {
      // The dialog shows its own errors; one closed or left meanwhile cannot, so say it here. A stop
      // cancelled before it was sent ends without a request, and Cancel already said so.
      if (attempt.cancelled && attempt.sent) toast.error(errorMessage(err));
    },
    onSettled: () => void client.invalidateQueries({ queryKey: qk.computers.all }),
  });
  // Effects on the dialog itself run only while it still shows this attempt:
  // reset() and unmounting detach it, so a dismissed attempt changes nothing here.
  const press = (force: boolean) => {
    const attempt: Attempt = { cancelled: false, sent: false };
    current.current = attempt;
    setNotice(null);
    stop.mutate(
      { force, snapshot, fromPolicy: !chosen, attempt },
      {
        onSuccess: (r) => {
          if (r.kind === "stopped") return close();
          setSnapshot(r.snapshotOnShutdown);
          setNotice(snapshotDefaultChangedNotice(r.snapshotOnShutdown));
        },
        onError: (err) => {
          if (isLeased(err)) setLeased(err.message);
        },
      },
    );
  };
  // Leaving the page cancels a stop not yet sent, as Cancel does.
  useEffect(() => () => {
    if (current.current) current.current.cancelled = true;
    current.current = null;
  }, []);
  const close = () => {
    const attempt = current.current;
    current.current = null;
    if (attempt) attempt.cancelled = true;
    if (stop.isPending && attempt?.sent) toast.show(`The stop request for ${computer.name} was already sent, so it may still stop.`, "info");
    else if (stop.isPending) toast.show(`Cancelled. ${computer.name} was not stopped.`, "info");
    setLeased(null);
    stop.reset();
    onClose();
  };
  const holders = computer.leases.map((l) => holderView(l.holder, conversations, l.holderLabel));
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
                ? "Forcing the stop ends that work, and the work fails."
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
