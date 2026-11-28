/** In place of the composer when no bot in the chat can answer because they are archived. */
import { useState } from "react";
import type { Bot, Conversation } from "@botyard/core";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Icon } from "../../ui/index.ts";
import { DeleteBotDialog, purgeDate, useBotArchive, useBotLifecycle, useBotLifecycles } from "../bots/archive.tsx";

const barClass = "flex flex-col gap-3 border-t border-line bg-surface px-4 pb-4 pt-3.5 shell:rounded-panel shell:border";

/** Members are not told other people's names, so the creator is described. */
const whoCanRestore = (bot: Bot) => (bot.createdBy ? "the person who created it or an admin" : "an admin");

/** A direct chat. `hasFiles`: its computer has saved files that a restore brings back. */
export function ArchivedBar({ bot, hasFiles }: { bot: Bot; hasFiles: boolean }) {
  const { mayManage } = useViewer();
  const { restore } = useBotArchive();
  const pending = useBotLifecycle(bot.id);
  const [deleting, setDeleting] = useState(false);
  const manage = mayManage(bot.createdBy);
  const when = purgeDate(bot);
  return (
    <section aria-label={`${bot.name} is archived`} className={barClass}>
      <p className="m-0 text-[14px]">
        <strong className="font-semibold">{bot.name} is archived and can't answer.</strong>{" "}
        {manage
          ? `It's deleted for good on ${when} unless you restore it.${hasFiles ? " Its files come back with it." : ""}`
          : `It's deleted for good on ${when}. To keep it, ask ${whoCanRestore(bot)} to restore it.`}
      </p>
      {manage && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            icon={<Icon.Restore size={16} />}
            loading={restore.isPending || pending?.action === "restore"}
            disabled={!!pending}
            onClick={() => restore.mutate({ bot })}
            className="max-shell:h-11 max-shell:flex-1"
          >
            Restore {bot.name}
          </Button>
          <Button variant="danger" className="max-shell:h-11" onClick={() => setDeleting(true)}>
            Delete now…
          </Button>
        </div>
      )}
      <DeleteBotDialog bot={bot} open={deleting} onClose={() => setDeleting(false)} />
    </section>
  );
}

/**
 * True when a bot of this group chat was deleted (or its archive time is up): the
 * server keeps such a chat read-only, even for the bots still in it.
 */
export function groupClosedByDeletion(conversation: Pick<Conversation, "kind" | "botIds">, bots: ReadonlyMap<string, Bot>, now = Date.now()): boolean {
  if (conversation.kind !== "group") return false;
  return conversation.botIds.some((id) => {
    const bot = bots.get(id);
    return !bot || (bot.archived !== undefined && bot.archived.purgeAt <= now);
  });
}

/** A group chat one of whose bots was deleted. */
export function DeletedGroupBar() {
  return (
    <section aria-label="This chat is read-only" className={barClass}>
      <p className="m-0 text-[14px]">
        <strong className="font-semibold">A bot in this chat was deleted, so the chat is read-only now.</strong> You can still read it.
      </p>
    </section>
  );
}

/** A group chat whose bots are all archived: restoring any one of them lets the chat go on. */
export function ArchivedGroupBar({ bots }: { bots: Bot[] }) {
  const { mayManage } = useViewer();
  const { restore } = useBotArchive();
  const pending = useBotLifecycles();
  const manageable = bots.filter((b) => mayManage(b.createdBy));
  if (bots.length === 0) {
    return (
      <section aria-label="No bot here can answer" className={barClass}>
        <p className="m-0 text-[14px]">
          <strong className="font-semibold">The bots in this chat were deleted.</strong> You can read it, but no one can answer.
        </p>
      </section>
    );
  }
  return (
    <section aria-label="Every bot here is archived" className={barClass}>
      <p className="m-0 text-[14px]">
        <strong className="font-semibold">Every bot in this chat is archived, so none can answer.</strong>{" "}
        {manageable.length > 0
          ? "Restore one to carry on."
          : `To carry on, ask ${bots.length === 1 ? whoCanRestore(bots[0]!) : "the people who created them or an admin"} to restore one.`}
      </p>
      {manageable.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {manageable.map((b) => {
            const active = pending.get(b.id);
            return (
              <Button
                key={b.id}
                icon={<Icon.Restore size={16} />}
                loading={(restore.isPending && restore.variables?.bot.id === b.id) || active?.action === "restore"}
                disabled={restore.isPending || !!active}
                onClick={() => restore.mutate({ bot: b })}
                className="max-shell:h-11"
              >
                Restore {b.name}
              </Button>
            );
          })}
        </div>
      )}
    </section>
  );
}
