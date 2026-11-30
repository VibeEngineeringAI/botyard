/**
 * Items a bot registered from a chat (`register_mcp_server`): where they came from, and removing them from the
 * Marketplace (`DELETE /api/marketplace/items/:id`). The server decides who may remove one (`custom.removable`:
 * its creator or an admin) and refuses while it is still installed; its message is shown as is.
 */
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { useTakeBack } from "../../lib/takeBack.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Dialog, Icon, useToast } from "../../ui/index.ts";
import { useBotList, useRemoveCustomItem } from "./hooks.ts";
import { routeVisit } from "./InstallPanel.tsx";
import type { CustomOrigin, ItemDetail } from "./logic.ts";

const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export function ChatOrigin({ item, custom }: { item: ItemDetail; custom: CustomOrigin }) {
  const { user } = useViewer();
  const bots = useBotList();
  const bot = bots.data?.items.find((b) => b.id === custom.botId);
  const toast = useToast();
  const navigate = useNavigate();
  const router = useRouter();
  const [confirm, setConfirm] = useState(false);
  const remove = useRemoveCustomItem<{ visit: { current: () => boolean } }>(item.id, {
    onSuccess: ({ visit }) => {
      setConfirm(false);
      toast.success(`${item.name} removed from Marketplace.`);
      // Only someone still on the visit that asked is taken to the catalog; anyone who went elsewhere stays there.
      if (visit.current()) void navigate({ to: "/marketplace", search: { tab: "mcp" } });
    },
    // While the confirmation is open the error is shown there.
    onError: (err) => {
      if (!guard.shown.current) toast.error(`${item.name} was not removed. ${errorMessage(err)}`);
    },
  });
  const guard = useTakeBack(confirm, [remove], () => setConfirm(false));

  return (
    <section aria-label="Where it came from" className="flex max-w-[680px] flex-col gap-2.5 rounded-panel border border-line bg-surface px-3 py-2.5 text-[13px]">
      <p className="m-0 flex items-start gap-2">
        <Icon.Chats size={16} className="mt-px shrink-0 text-subtle" />
        <span>
          Added from a chat with{" "}
          {bot ? (
            <Link to="/chats/bots/$botId" params={{ botId: bot.id }} className="font-medium text-accent hover:underline">
              {bot.name}
            </Link>
          ) : (
            "a bot you can't see"
          )}
          {custom.createdBy === user.id ? ", by you," : ""} on {day(custom.createdAt)}. Botyard has not reviewed this server: read what it can do before
          installing it on other bots.
        </span>
      </p>
      {custom.removable &&
        (item.install ? (
          <p className="m-0 text-subtle">To remove it from the Marketplace, uninstall it first.</p>
        ) : (
          <div>
            <Button variant="danger" size="sm" icon={<Icon.Trash size={14} />} onClick={() => setConfirm(true)} loading={remove.isPending}>
              Remove from Marketplace
            </Button>
          </div>
        ))}
      <Dialog
        open={confirm}
        onClose={guard.close}
        title={`Remove ${item.name} from Marketplace?`}
        footer={
          <>
            <Button disabled={guard.sending} onClick={guard.close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              className="border-danger bg-danger"
              loading={remove.isPending}
              onClick={() => guard.once(() => remove.mutate({ visit: routeVisit(router.history) }))}
            >
              Remove
            </Button>
          </>
        }
      >
        <p className="m-0 text-[14px]">Nobody will be able to find or install it. A bot can add it again from a chat later.</p>
        {remove.isPaused && (
          <p role="status" className="m-0 mt-3 text-[13px] text-subtle">
            You're offline. {item.name} will be removed when you're back online. Cancel to keep it.
          </p>
        )}
        {remove.error && (
          <p role="alert" className="m-0 mt-3 text-[13px] text-danger">
            {errorMessage(remove.error)}
          </p>
        )}
      </Dialog>
    </section>
  );
}
