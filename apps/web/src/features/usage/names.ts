import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { UsageDimension } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useProfiles } from "../models/hooks.ts";
import { TASK_INFO } from "../models/logic.ts";
import type { GroupRef } from "./logic.ts";

export interface Named {
  label: string;
  /** A second line: the model's slug, what kind of work a task is, why there is no person. */
  sub?: string;
  /** The second line is a machine name. */
  mono?: boolean;
}

const ANSWERS = new Set(["chat", "tool-use", "unattended"]);

/** Which dimension a group reference belongs to. */
export function dimensionOf(ref: GroupRef): UsageDimension {
  if (ref.userId !== undefined) return "user";
  if (ref.botId !== undefined) return "bot";
  if (ref.model !== undefined) return "model";
  if (ref.provider !== undefined) return "provider";
  return "task";
}

/** Names for the ids in a usage report: people, bots, providers, model profiles, tasks. */
export function useNames(): (ref: GroupRef) => Named {
  const users = useQuery({ queryKey: qk.users.list, queryFn: api.users.list });
  const bots = useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list });
  const profiles = useProfiles();
  return useMemo(() => {
    const userNames = new Map((users.data?.items ?? []).map((u) => [u.id, u.name]));
    const botNames = new Map((bots.data?.items ?? []).map((b) => [b.id, b.name]));
    const providerNames = new Map((providers.data?.items ?? []).map((p) => [p.id, p.name]));
    const profileLabels = new Map((profiles.data?.items ?? []).map((p) => [`${p.provider}\n${p.model}`, p.label]));
    const provider = (id: string) => providerNames.get(id) ?? (id === "prv_demo" ? "Built-in demo" : "Removed provider");
    return (ref: GroupRef): Named => {
      switch (dimensionOf(ref)) {
        case "user":
          if (ref.userId === null) return { label: "No person", sub: "Work in conversations that belong to nobody" };
          if (ref.userId === "service") return { label: "API token", sub: "Requests made with the server's token" };
          return { label: userNames.get(ref.userId!) ?? "Removed person" };
        case "bot":
          return { label: botNames.get(ref.botId!) ?? "Deleted bot" };
        case "model": {
          const label = profileLabels.get(`${ref.provider}\n${ref.model}`);
          return label ? { label, sub: `${provider(ref.provider!)} · ${ref.model}`, mono: true } : { label: ref.model!, sub: provider(ref.provider!) };
        }
        case "provider":
          return { label: provider(ref.provider!) };
        case "task":
          return { label: TASK_INFO[ref.task!]?.label ?? ref.task!, sub: ANSWERS.has(ref.task!) ? "Answering" : "Background work" };
      }
    };
  }, [users.data, bots.data, providers.data, profiles.data]);
}
