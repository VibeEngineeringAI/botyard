import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { onAppWake } from "../../lib/native.ts";
import { browserApi } from "./api.ts";
import { screenQueryKey } from "./useScreenSession.ts";

/**
 * Keeps a human takeover lease alive while `ScreenView` is unmounted (for example,
 * when the user closes the mobile side drawer via Android Back mid-login).
 */
export function useControlLease(
  conversationId: string,
  options: { botId?: string; active: boolean },
): void {
  const { botId, active } = options;
  const client = useQueryClient();

  useEffect(() => {
    if (!active || !conversationId) return;

    const sendHeartbeat = (keepalive = false) => {
      void browserApi
        .control(conversationId, { action: "heartbeat", ...(botId ? { botId } : {}) }, keepalive ? { keepalive: true } : undefined)
        .catch(() => {
          void client.invalidateQueries({ queryKey: screenQueryKey(conversationId, botId) });
        });
    };

    const interval = setInterval(() => sendHeartbeat(false), 20_000);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") sendHeartbeat(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    const offWake = onAppWake(() => {
      sendHeartbeat(false);
      void client.invalidateQueries({ queryKey: screenQueryKey(conversationId, botId) });
    });

    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
      offWake();
    };
  }, [active, botId, client, conversationId]);
}
