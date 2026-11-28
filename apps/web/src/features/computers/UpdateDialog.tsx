import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Computer } from "@botyard/core";
import { ApiError, api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Dialog, useToast } from "../../ui/index.ts";
import { holderView, type ConversationRef } from "./model.ts";

/**
 * Confirms a restart onto the newest base image. Like a stop, the first attempt never
 * forces; a leased computer is explained and, for those who may, offered a forced update.
 */
export function UpdateDialog({
  computer,
  conversations,
  mayForce,
  open,
  onClose,
}: {
  computer: Computer;
  conversations: ReadonlyMap<string, ConversationRef>;
  /** Forcing needs the bot's creator or an admin (403 `not_owner` otherwise). */
  mayForce: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  const [leased, setLeased] = useState(false);
  const update = useMutation({
    mutationFn: (force: boolean) => api.computers.update(computer.id, { force }),
    onSuccess: ({ outcome, computer: c, backup }) => {
      client.setQueryData(qk.computers.detail(c.id), c);
      void client.invalidateQueries({ queryKey: qk.computers.all });
      toast.success(
        outcome === "updated" ? `${computer.name} restarted onto the new image.${backup ? " Its disk was backed up first." : ""}`
          : outcome === "current" ? `${computer.name} already runs the newest image.`
          : `${computer.name} is stopped. It boots the newest image when it next starts.`,
      );
      close();
    },
    onError: (err, force) => {
      setLeased(!force && err instanceof ApiError && err.code === "leased");
    },
  });
  const close = () => {
    setLeased(false);
    update.reset();
    onClose();
  };
  const holders = computer.leases.map((l) => holderView(l.holder, conversations));
  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Update ${computer.name}?`}
      description="Its disk is backed up to the backup bucket if this server has one; it then powers off, saves a snapshot and boots the newest base image. Its files and installed packages are kept; programs running on it stop. If the new image fails to boot, its next start goes back to that snapshot."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          {leased ? (
            mayForce && (
              <Button variant="danger" loading={update.isPending} onClick={() => update.mutate(true)}>
                Force update
              </Button>
            )
          ) : (
            <Button variant="primary" loading={update.isPending} onClick={() => update.mutate(false)}>
              Update
            </Button>
          )}
        </>
      }
    >
      {leased && (
        <div role="alert" className="flex flex-col gap-1 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px]">
          <strong className="font-semibold text-danger">It is in use.</strong>
          <span>
            {holders.length && !holders.every((h) => h.kind === "In use")
              ? `Held by ${holders.map((h) => (h.detail ? `${h.kind.toLowerCase()} “${h.detail}”` : h.kind.toLowerCase())).join(", ")}.`
              : "Someone is using it right now."}{" "}
            {mayForce
              ? "A forced update ends those leases; the work in them fails."
              : "Try again when it's free, or let it update by itself once it is idle. Only the bot's creator or an admin can force it."}
          </span>
        </div>
      )}
      {update.error && !leased && (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {errorMessage(update.error)}
        </p>
      )}
    </Dialog>
  );
}
