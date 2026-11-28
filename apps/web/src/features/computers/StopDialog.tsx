import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Computer } from "@botyard/core";
import { ApiError, api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { Button, Checkbox, Dialog, useToast } from "../../ui/index.ts";
import { holderView, type ConversationRef } from "./model.ts";

interface StopDialogProps {
  computer: Computer;
  defaultSnapshot: boolean;
  conversations: ReadonlyMap<string, ConversationRef>;
  /** Force-stopping needs the bot's creator or an admin (403 `not_owner` otherwise). */
  mayForce: boolean;
  open: boolean;
  onClose: () => void;
}

/**
 * Confirms a stop. The first attempt never forces; if the server answers that
 * the computer is leased, the dialog explains who holds it and offers a forced
 * stop to those who may force it (the bot's creator or an admin). A stop confirmed
 * offline is taken back by Cancel, closing or leaving (see lib/takeBack.ts).
 *
 * Each opening gets its own instance, so a stop already sent from an earlier
 * opening reports as a toast and never closes or changes a later one.
 */
export function StopDialog({ open, ...props }: StopDialogProps) {
  return open ? <StopDialogOpen {...props} /> : null;
}

interface Stop {
  force: boolean;
  snapshot: boolean;
}

function StopDialogOpen({ computer, defaultSnapshot, conversations, mayForce, onClose }: Omit<StopDialogProps, "open">) {
  const client = useQueryClient();
  const toast = useToast();
  const [snapshot, setSnapshot] = useState(defaultSnapshot);
  const [leased, setLeased] = useState<string | null>(null);
  // The snapshot choice is the one confirmed, not whatever the checkbox says when the connection returns.
  const stop = useDiscardableMutation({
    mutationFn: ({ force, snapshot }: Stop) => api.computers.stop(computer.id, { force, snapshot }),
    onSuccess: (c: Computer) => {
      client.setQueryData(qk.computers.detail(c.id), c);
      void client.invalidateQueries({ queryKey: qk.computers.all });
      toast.success(`${computer.name} stopped.`);
      if (guard.shown.current) onClose();
    },
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${computer.name} did not stop. ${errorMessage(err)}`);
      else if (err instanceof ApiError && err.code === "leased") setLeased(err.message);
    },
  });
  const guard = useTakeBack(true, [stop], onClose);
  const close = guard.close;
  const holders = computer.leases.map((l) => holderView(l.holder, conversations));
  return (
    <Dialog
      open
      onClose={close}
      title={`Stop ${computer.name}?`}
      description="Anything running on it ends. Its disk is kept on this host either way."
      footer={
        <>
          <Button variant="ghost" disabled={guard.sending} onClick={close}>
            Cancel
          </Button>
          {leased ? (
            mayForce && (
              <Button variant="danger" loading={stop.isPending} onClick={() => guard.once(() => stop.mutate({ force: true, snapshot }))}>
                Force stop
              </Button>
            )
          ) : (
            <Button variant="primary" loading={stop.isPending} onClick={() => guard.once(() => stop.mutate({ force: false, snapshot }))}>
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
          disabled={stop.isPending}
          onChange={(e) => setSnapshot(e.target.checked)}
        />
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
        {stop.isPaused && (
          <p role="status" className="m-0 text-[13px] text-subtle">
            You're offline. {computer.name} will stop when you're back online. Cancel to keep it running.
          </p>
        )}
        {stop.error && !leased && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(stop.error)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
