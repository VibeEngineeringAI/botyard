/**
 * Routines and webhooks belong to whoever created them. Members only ever get
 * their own from the server; admins get everyone's, but for other people's
 * items only the metadata (no run results, request bodies or conversations,
 * which belong to the creator). These helpers name the creator for admins and
 * split an admin's lists into theirs and other people's.
 */
import { Navigate, useRouterState } from "@tanstack/react-router";
import { BREAKPOINTS, useMediaQuery } from "../../lib/media.ts";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";

/** The name for a creator id: "you", a person's name (admins can list people), or a plain fallback. */
export function useCreatorName(): (createdBy: string | undefined) => string {
  const { user, isAdmin } = useViewer();
  const users = useQuery({ queryKey: qk.users.list, queryFn: api.users.list, enabled: isAdmin, retry: false, staleTime: 60_000 });
  return (createdBy) => {
    if (createdBy === user.id) return "you";
    if (!createdBy) return "no one recorded (created before accounts)";
    return users.data?.items.find((u) => u.id === createdBy)?.name ?? "someone else";
  };
}

export interface Ownership {
  /** The viewer created it. */
  mine: boolean;
  /** An admin looking at someone else's item: metadata only. */
  othersItem: boolean;
  creator: string;
}

/** Members are only ever sent their own items, so for them everything listed is theirs. */
export function useOwnership(createdBy: string | undefined, exists = true): Ownership {
  const { user, isAdmin } = useViewer();
  const name = useCreatorName();
  const mine = !exists || !isAdmin || createdBy === user.id;
  return { mine, othersItem: !mine, creator: name(createdBy) };
}

/**
 * A list of things people create. Members see their own list as is; admins see
 * "Yours" first, then "Other people's".
 */
export function OwnedList<T extends { id: string; createdBy?: string }>({ items, base, label, render }: { items: T[]; base: "/routines" | "/webhooks"; label: string; render: (item: T) => ReactNode }) {
  const { user, isAdmin } = useViewer();
  const mine = items.filter((i) => i.createdBy === user.id);
  const others = items.filter((i) => i.createdBy !== user.id);
  const desktop = useMediaQuery(BREAKPOINTS.shell);
  const path = useRouterState({ select: (s) => s.location.pathname });
  const first = isAdmin ? mine[0] ?? others[0] : items[0];
  if (desktop && first && (path === base || path === base + "/")) {
    return base === "/routines"
      ? <Navigate to="/routines/$routineId" params={{ routineId: first.id }} replace />
      : <Navigate to="/webhooks/$endpointId" params={{ endpointId: first.id }} replace />;
  }
  const list = (xs: T[], aria: string) => (
    <ul aria-label={aria} className="m-0 flex list-none flex-col gap-0.5 p-2 max-shell:p-0">
      {xs.map(render)}
    </ul>
  );
  if (!isAdmin || others.length === 0) return list(isAdmin ? mine : items, label);
  return (
    <>
      {mine.length > 0 && (
        <>
          <h3 className="m-0 px-4 pt-3 label-caps">Yours</h3>
          {list(mine, `Your ${label.toLowerCase()}`)}
        </>
      )}
      <h3 className="m-0 px-4 pt-3 label-caps">Other people's</h3>
      <p className="m-0 px-4 text-[12px] text-subtle">You see when these run, not what they produced.</p>
      {list(others, `Other people's ${label.toLowerCase()}`)}
    </>
  );
}

/** The line at the top of someone else's routine or endpoint, for admins. */
export function OthersItemNote({ creator, kind }: { creator: string; kind: "routine" | "endpoint" }) {
  return (
    <p role="note" className="m-0 rounded-panel border border-line bg-surface px-4 py-3 text-[13px]">
      Created by <strong className="font-semibold">{creator}</strong>. As an admin you can change or delete this {kind} and see when it ran.{" "}
      {kind === "routine" ? "Its results and conversations" : "Request bodies and the runs they started"} stay private to the person who created it.
    </p>
  );
}
