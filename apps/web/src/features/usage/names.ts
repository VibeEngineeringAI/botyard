import { useQuery, type FetchStatus, type QueryFunctionContext } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ModelProfile, PublicProvider, PublicUser, UsageDimension } from "@botyard/core";
import { api, request, type List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { TASK_INFO } from "../models/logic.ts";
import type { GroupRef } from "./logic.ts";

export interface Named {
  label: string;
  /** A second line: the model's slug, what kind of work a task is, why there is no person. */
  sub?: string;
  /** The second line is a machine name. */
  mono?: boolean;
}

const ANSWERS = new Set(["chat", "tool-use", "unattended", "voice"]);

/** Which dimension a group reference belongs to. */
export function dimensionOf(ref: GroupRef): UsageDimension {
  if (ref.userId !== undefined) return "user";
  if (ref.botId !== undefined) return "bot";
  if (ref.model !== undefined) return "model";
  if (ref.provider !== undefined) return "provider";
  return "task";
}

/** A list query's answer as a name book: what it named, and whether a missing id really means gone. */
interface NameBook {
  names: ReadonlyMap<string, string>;
  /** The list arrived whole (no further page) and the last fetch did not fail, so an id not in it no longer exists. */
  complete: boolean;
  /** An answer is on its way. */
  loading: boolean;
}

/**
 * `failed`: the last fetch of the list failed (not allowed to read it, server error, offline).
 * `fetch`: TanStack Query's fetch status; a list being fetched again may be about to name an id the
 * older answer did not have, and a paused one is waiting for the network to come back.
 */
export function nameBook(data: List<{ id: string; name: string }> | undefined, failed: boolean, fetch: FetchStatus): NameBook {
  return {
    names: new Map((data?.items ?? []).map((item) => [item.id, item.name])),
    complete: data !== undefined && data.cursor === undefined && !failed && fetch === "idle",
    loading: !failed && fetch === "fetching",
  };
}

/** The end of an id, enough to tell two deleted things apart: "bot_01JX…a1b2c3" → "a1b2c3". */
export function shortId(id: string): string {
  return id.slice(id.indexOf("_") + 1).slice(-6);
}

/** The word for something deleted, with the end of its id, so two deleted bots or people are not one name. */
export function goneLabel(gone: string, id: string): string {
  return `${gone} · ${shortId(id)}`;
}

/**
 * The name for an id, or, when it is not in the book, either the word for something deleted
 * (only once a whole list has said so, with its id to tell it from others) or the id itself
 * with why the name is missing.
 */
export function lookUp(book: NameBook, id: string, gone: string): Named {
  const name = book.names.get(id);
  if (name !== undefined) return { label: name };
  if (book.complete) return { label: goneLabel(gone, id), sub: id, mono: true };
  return { label: id, sub: book.loading ? "Looking up the name…" : "Name not available right now" };
}

/**
 * The lists the page names things from. Each hands TanStack Query's signal to the request, so a fetch
 * still open when the page goes away is aborted: an old request answering 401 after someone has signed
 * in again would otherwise end the new session. `api.users.list`, `api.providers.list` and
 * `api.models.profiles` take no signal, so those three go through `request` here.
 */
export const nameLists = {
  users: { queryKey: qk.users.list, queryFn: ({ signal }: QueryFunctionContext) => request<List<PublicUser>>("GET", "/api/users", { signal }) },
  bots: { queryKey: qk.bots.list, queryFn: ({ signal }: QueryFunctionContext) => api.bots.list({ signal }) },
  providers: { queryKey: qk.providers.all, queryFn: ({ signal }: QueryFunctionContext) => request<List<PublicProvider>>("GET", "/api/providers", { signal }) },
  profiles: { queryKey: qk.models.profiles, queryFn: ({ signal }: QueryFunctionContext) => request<List<ModelProfile>>("GET", "/api/models/profiles", { signal }) },
};

/** Model profiles by id. */
export function useProfileMap(): ReadonlyMap<string, ModelProfile> {
  const profiles = useQuery(nameLists.profiles);
  return useMemo(() => new Map((profiles.data?.items ?? []).map((p) => [p.id, p])), [profiles.data]);
}

/** Names for the ids in a usage report: people, bots, providers, model profiles, tasks. */
export function useNames(): (ref: GroupRef) => Named {
  const users = useQuery(nameLists.users);
  const bots = useQuery(nameLists.bots);
  const providers = useQuery(nameLists.providers);
  const profiles = useQuery(nameLists.profiles);
  const userBook = useMemo(() => nameBook(users.data, users.isError, users.fetchStatus), [users.data, users.isError, users.fetchStatus]);
  const botBook = useMemo(() => nameBook(bots.data, bots.isError, bots.fetchStatus), [bots.data, bots.isError, bots.fetchStatus]);
  const providerBook = useMemo(() => nameBook(providers.data, providers.isError, providers.fetchStatus), [providers.data, providers.isError, providers.fetchStatus]);
  return useMemo(() => {
    const profileLabels = new Map((profiles.data?.items ?? []).map((p) => [`${p.provider}\n${p.model}`, p.label]));
    // The built-in demo provider is not stored, so the list never names it.
    const provider = (id: string): Named => (id === "prv_demo" && !providerBook.names.has(id) ? { label: "Built-in demo" } : lookUp(providerBook, id, "Removed provider"));
    return (ref: GroupRef): Named => {
      switch (dimensionOf(ref)) {
        case "user":
          if (ref.userId === null) return { label: "No person", sub: "Work in conversations that belong to nobody" };
          if (ref.userId === "service") return { label: "API token", sub: "Requests made with the server's token" };
          return lookUp(userBook, ref.userId!, "Removed person");
        case "bot":
          return lookUp(botBook, ref.botId!, "Deleted bot");
        case "model": {
          const label = profileLabels.get(`${ref.provider}\n${ref.model}`);
          return label ? { label, sub: `${provider(ref.provider!).label} · ${ref.model}`, mono: true } : { label: ref.model!, sub: provider(ref.provider!).label };
        }
        case "provider":
          return provider(ref.provider!);
        case "task":
          return { label: TASK_INFO[ref.task!]?.label ?? ref.task!, sub: ANSWERS.has(ref.task!) ? "Answering" : "Background work" };
      }
    };
  }, [userBook, botBook, providerBook, profiles.data]);
}
