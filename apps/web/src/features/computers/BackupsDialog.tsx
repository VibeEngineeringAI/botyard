import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Computer } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { bytes } from "../../lib/format.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Dialog, QueryState, useToast } from "../../ui/index.ts";
import { imageLabel } from "./model.ts";

function retentionNote(days: number | undefined): string | null {
  if (days === undefined || days <= 0) return null;
  return `Backups are kept for ${days} ${days === 1 ? "day" : "days"}.`;
}

/**
 * The disk backups taken before image updates. Restoring one makes it the computer's saved
 * disk, so it needs the computer stopped and the bot's creator or an admin.
 */
export function BackupsDialog({ computer, mayRestore, open, onClose }: { computer: Computer; mayRestore: boolean; open: boolean; onClose: () => void }) {
  const client = useQueryClient();
  const toast = useToast();
  const query = useQuery({ queryKey: qk.computers.backups(computer.id), queryFn: () => api.computers.backups(computer.id), enabled: open });
  const restore = useMutation({
    mutationFn: (backupId: string) => api.computers.restoreBackup(computer.id, backupId),
    onSuccess: (c) => {
      client.setQueryData(qk.computers.detail(c.id), c);
      void client.invalidateQueries({ queryKey: qk.computers.all });
      toast.success(`${computer.name} starts from the backup next time.`);
      close();
    },
  });
  const close = () => {
    restore.reset();
    onClose();
  };
  const stopped = computer.state === "stopped" || computer.state === "failed";
  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Backups of ${computer.name}`}
      description="Copies of its disk taken before it was updated onto a newer base image. Restoring one replaces everything on the disk, including changes made since."
    >
      <QueryState query={query}>
        {({ configured, retentionDays, items }) => {
          const retention = retentionNote(retentionDays);
          return !configured ? (
            <p className="m-0 text-[13px] text-subtle">This server has no backup bucket, so updates keep no backups.</p>
          ) : items.length === 0 ? (
            <p className="m-0 text-[13px] text-subtle">
              No backups. One is taken before each update.{retention ? ` ${retention}` : ""}
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {!mayRestore ? (
                <p className="m-0 text-[13px] text-subtle">Only the bot's creator or an admin can restore a backup.</p>
              ) : !stopped ? (
                <p className="m-0 text-[13px] text-subtle">Stop the computer to restore a backup.</p>
              ) : null}
              <ul aria-label="Backups" className="m-0 flex list-none flex-col gap-2 p-0">
                {items.map((b) => (
                  <li key={b.id} className="flex items-center justify-between gap-3 text-[13px]">
                    <span className="flex min-w-0 flex-col">
                      <LocalTime at={b.at} show="shortWhen" />
                      <span className="truncate text-[12px] text-subtle" title={b.image}>
                        {b.image ? imageLabel(b.image) : "Unknown image"} · {bytes(b.storedBytes)}
                      </span>
                    </span>
                    {mayRestore && (
                      <Button size="sm" disabled={!stopped || restore.isPending} loading={restore.isPending && restore.variables === b.id} onClick={() => restore.mutate(b.id)}>
                        Restore
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              {retention && <p className="m-0 text-[12px] text-subtle">{retention}</p>}
              {restore.error && (
                <p role="alert" className="m-0 text-[13px] text-danger">
                  {errorMessage(restore.error)}
                </p>
              )}
            </div>
          );
        }}
      </QueryState>
    </Dialog>
  );
}
