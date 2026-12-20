import { useMutationState } from "@tanstack/react-query";
import { useMemo } from "react";

/** Shared mutation key for starting a bot's computer (variables: botId). */
export const START_COMPUTER_KEY = ["computers", "start"] as const;

/** Bot ids that currently have a computer start request in flight from any entry point. */
export function useStartingBots(): ReadonlySet<string> {
  const ids = useMutationState({
    filters: { mutationKey: START_COMPUTER_KEY, status: "pending" },
    select: (m) => m.state.variables as string | undefined,
  });
  return useMemo(() => new Set(ids.filter((id): id is string => typeof id === "string")), [ids]);
}
