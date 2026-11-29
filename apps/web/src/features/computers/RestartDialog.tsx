import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Computer } from "@botyard/core";
import { ApiError, api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Checkbox, Dialog, useToast } from "../../ui/index.ts";
import { canOperate, holderView, type ConversationRef } from "./model.ts";

type RecoveryMode = "restart" | "discardDirty" | "cold";

/**
 * Restart (stop, then boot from its disk), discard unsaved local changes to restore
 * the last snapshot, or cold boot (boot with a fresh, empty disk; the saved one is
 * not restored). Like StopDialog, the first attempt never forces.
 */
export function RestartDialog({
  computer,
  cold,
  defaultDiscardDirty = false,
  defaultSnapshot,
  conversations,
  mayForce,
  open,
  onClose,
}: {
  computer: Computer;
  cold: boolean;
  /** Open directly in "discard unsaved changes and restore last snapshot" recovery mode. */
  defaultDiscardDirty?: boolean;
  defaultSnapshot: boolean;
  conversations: ReadonlyMap<string, ConversationRef>;
  /** Forcing, discarding unsaved changes, and cold boots need the bot's creator or an admin. */
  mayForce: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const toast = useToast();
  const running = canOperate(computer);
  const canDiscardDirty = Boolean(computer.dirtyLocal && computer.lastSnapshot && mayForce);
  const recoveryChoice = canDiscardDirty && (cold || defaultDiscardDirty);
  const [mode, setMode] = useState<RecoveryMode>(defaultDiscardDirty && canDiscardDirty ? "discardDirty" : cold ? "cold" : "restart");
  // A cold boot or discardDirty throws local disk changes away, so saving a snapshot first only costs time (or overwrites it).
  const [snapshot, setSnapshot] = useState(cold || defaultDiscardDirty ? false : defaultSnapshot);
  const [understood, setUnderstood] = useState(false);
  const [leased, setLeased] = useState<string | null>(null);
  const isCold = mode === "cold";
  const isDiscardDirty = mode === "discardDirty";
  const destructive = isCold || isDiscardDirty;
  const selectMode = (next: RecoveryMode) => {
    setMode(next);
    setUnderstood(false);
    if (next !== "restart") setSnapshot(false);
  };
  const restart = useMutation({
    mutationFn: (force: boolean) => {
      if (isDiscardDirty) {
        return running
          ? api.computers.restart(computer.id, { force, snapshot: false, discardDirty: true })
          : api.computers.start(computer.botId, { discardDirty: true });
      }
      if (isCold) {
        return running
          ? api.computers.restart(computer.id, { force, snapshot: false, cold: true })
          : api.computers.start(computer.botId, { cold: true });
      }
      return running
        ? api.computers.restart(computer.id, { force, snapshot })
        : api.computers.start(computer.botId, {});
    },
    onSuccess: (c) => {
      client.setQueryData(qk.computers.detail(c.id), c);
      void client.invalidateQueries({ queryKey: qk.computers.all });
      toast.success(
        isCold
          ? `${computer.name} booted with a fresh disk.`
          : isDiscardDirty
            ? `${computer.name} restored from its last snapshot.`
            : `${computer.name} restarted.`,
      );
      close();
    },
    onError: (err) => {
      void client.invalidateQueries({ queryKey: qk.computers.all });
      if (err instanceof ApiError && err.code === "leased") setLeased(err.message);
    },
  });
  const close = () => {
    setLeased(null);
    setUnderstood(false);
    restart.reset();
    onClose();
  };
  const holders = computer.leases.map((l) => holderView(l.holder, conversations, l.holderLabel));
  const verb = isCold ? "Cold boot" : isDiscardDirty ? "Restore snapshot" : "Restart";
  const title = isCold
    ? `Cold boot ${computer.name} with a fresh disk?`
    : isDiscardDirty
      ? `Restore ${computer.name} from its last snapshot?`
      : `Restart ${computer.name}?`;
  const description = isCold
    ? "It boots with an empty disk instead of restoring its last snapshot."
    : isDiscardDirty
      ? "Unsaved local disk changes are discarded and it boots from its last saved snapshot."
      : "Anything running on it ends. It boots again from its disk, restoring its last snapshot if this host has no newer copy.";
  return (
    <Dialog
      open={open}
      onClose={close}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          {leased ? (
            mayForce && (
              <Button variant="danger" loading={restart.isPending} disabled={destructive && !understood} onClick={() => restart.mutate(true)}>
                Force {verb.toLowerCase()}
              </Button>
            )
          ) : (
            <Button variant={destructive ? "danger" : "primary"} loading={restart.isPending} disabled={destructive && !understood} onClick={() => restart.mutate(false)}>
              {verb}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {recoveryChoice && (
          <fieldset className="m-0 flex flex-col gap-2 rounded-control border border-line bg-surface p-3 text-[13px]">
            <legend className="px-1 font-medium text-ink">Recovery option</legend>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="radio"
                name={`recovery-${computer.id}`}
                checked={isDiscardDirty}
                onChange={() => selectMode("discardDirty")}
                className="mt-0.5"
              />
              <span className="flex flex-col">
                <span className="font-medium text-ink">Discard unsaved local disk changes and restore last snapshot</span>
                <span className="text-subtle">Drops changes newer than the snapshot and boots from the last saved snapshot on a healthy host.</span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="radio"
                name={`recovery-${computer.id}`}
                checked={isCold}
                onChange={() => selectMode("cold")}
                className="mt-0.5"
              />
              <span className="flex flex-col">
                <span className="font-medium text-ink">Cold boot (fresh empty disk)</span>
                <span className="text-subtle">Deletes the current disk and skips restoring the last snapshot.</span>
              </span>
            </label>
          </fieldset>
        )}
        {isCold && (
          <div role="note" className="flex flex-col gap-1 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px]">
            <strong className="font-semibold text-danger">Files on its disk are lost.</strong>
            <span>
              The current disk on this host is deleted and the last snapshot is not restored. The snapshot stays in storage until the next one replaces it.
              {computer.dirtyLocal && " This computer has local changes newer than its snapshot; those are not saved anywhere."}
            </span>
          </div>
        )}
        {isDiscardDirty && (
          <div role="note" className="flex flex-col gap-1 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px]">
            <strong className="font-semibold text-danger">Unsaved local changes are lost.</strong>
            <span>
              Changes written since the last snapshot are discarded and cannot be recovered. The computer boots from its last saved snapshot.
            </span>
          </div>
        )}
        {running && !cold && !defaultDiscardDirty && canDiscardDirty && (
          <Checkbox
            label="Discard unsaved local disk changes and restore last snapshot"
            description="Drops changes newer than the last snapshot and restores from object storage instead."
            checked={isDiscardDirty}
            onChange={(e) => selectMode(e.target.checked ? "discardDirty" : "restart")}
          />
        )}
        {running && !destructive && (
          <Checkbox
            label="Save a snapshot first"
            description="Copies the disk to object storage before it stops."
            checked={snapshot}
            onChange={(e) => setSnapshot(e.target.checked)}
          />
        )}
        {isCold && <Checkbox label="I understand the files on this computer's disk are lost" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />}
        {isDiscardDirty && (
          <Checkbox
            label="I understand unsaved local disk changes will be lost"
            checked={understood}
            onChange={(e) => setUnderstood(e.target.checked)}
          />
        )}
        {leased && (
          <div role="alert" className="flex flex-col gap-1 rounded-control border border-line bg-sunken px-3 py-2.5 text-[13px]">
            <strong className="font-semibold text-danger">It is in use.</strong>
            <span>
              {holders.length && !holders.every((h) => h.kind === "In use")
                ? `Held by ${holders.map((h) => (h.detail ? `${h.kind.toLowerCase()} “${h.detail}”` : h.kind.toLowerCase())).join(", ")}.`
                : "Someone is using it right now."}{" "}
              {mayForce
                ? `Forcing the ${isDiscardDirty ? "restore" : verb.toLowerCase()} ends that work, and the work fails.`
                : "Try again when it's free. Only the bot's creator or an admin can force it."}
            </span>
          </div>
        )}
        {restart.error && !leased && (
          <p role="alert" className="m-0 text-[13px] text-danger">
            {errorMessage(restart.error)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
