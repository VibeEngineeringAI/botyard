import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Routine } from "@botyard/core";
import { errorMessage, type List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Switch, useToast } from "../../ui/index.ts";
import { ActionHint } from "../settings/ActionHint.tsx";
import { updateRoutine } from "./model.ts";

/**
 * The switch shows what the server has, never the request: until the server
 * answers, the scheduler still runs (or still does not run) the routine. The
 * request is sent at once, also offline, so a lost connection fails it with a
 * message instead of holding it back to apply later.
 */
export function EnabledSwitch({ r, withLabel }: { r: Routine; withLabel?: boolean }) {
  const client = useQueryClient();
  const toast = useToast();
  const toggle = useMutation({
    networkMode: "always",
    // Through updateRoutine so a slow answer cannot replace a newer copy of the routine in the cache.
    mutationFn: async (enabled: boolean) => (await updateRoutine(client, r.id, { enabled })).saved,
    onSuccess: (updated) => {
      client.setQueryData<List<Routine>>(qk.routines.list, (old) => old && { ...old, items: old.items.map((x) => (x.id === updated.id ? updated : x)) });
    },
    onError: (err, enabled) =>
      toast.error(`${r.name} was not ${enabled ? "turned on" : "paused"}: ${errorMessage(err)} It is still ${r.enabled ? "enabled" : "paused"}.`),
    onSettled: () => void client.invalidateQueries({ queryKey: qk.routines.all }),
  });
  const pending = toggle.isPending && (toggle.variables ? "Turning on…" : "Pausing…");
  return (
    <ActionHint reason={pending}>
      <Switch
        checked={r.enabled}
        disabled={toggle.isPending}
        aria-label={withLabel ? undefined : `${r.name} enabled`}
        label={withLabel ? (r.enabled ? "Enabled" : "Paused") : undefined}
        onChange={(v) => toggle.mutate(v)}
      />
    </ActionHint>
  );
}
