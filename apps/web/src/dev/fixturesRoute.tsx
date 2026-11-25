/** DEV ONLY: /dev/fixtures?to=/chats/g_launch&theme=dark&working=b_wren */
import { createRoute, redirect, type AnyRoute } from "@tanstack/react-router";
import { dispatchWorkspaceEvent } from "../lib/events.ts";

export function fixturesRoute(parent: AnyRoute) {
  return createRoute({
    getParentRoute: () => parent,
    path: "/dev/fixtures",
    beforeLoad: ({ location }) => {
      const search = new URLSearchParams(location.searchStr);
      const to = search.get("to") ?? "/chats/c_atlas";
      const working = search.get("working");
      if (working) {
        const conversationId = to.split("/").pop() ?? "";
        // After the thread mounts and subscribes.
        setTimeout(() => dispatchWorkspaceEvent({ type: "bot.working", conversationId, botId: working, active: true }), 300);
      }
      throw redirect({ href: to, replace: true });
    },
  });
}
