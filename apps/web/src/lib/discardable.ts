/**
 * A mutation that can be taken back until its request has gone out.
 *
 * TanStack Query pauses a mutation started while offline (the default
 * `networkMode: "online"`) and sends it when the connection comes back, from
 * the shared mutation cache. `reset()` only detaches this component from it,
 * and unmounting does not stop it either, so a confirmed Delete that the person
 * then cancelled would still be sent once they were back online. Each call here
 * carries a ticket that `discard()` marks; the mutation function checks it at
 * the moment it would send, and a discarded call ends without a request.
 */
import { useMutation, useQueryClient, type MutationKey } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";

/** The error a discarded call ends with. Never shown: `onError` is not called for it. */
export class Discarded extends Error {
  constructor() {
    super("Discarded before it was sent.");
    this.name = "Discarded";
  }
}

interface Ticket {
  state: "waiting" | "sent" | "discarded";
  /** Stops watching the cache for this call's pause (see `onPause`). */
  unwatch?: () => void;
}

interface Call<V> {
  vars: V;
  ticket: Ticket;
}

export interface DiscardableOptions<D, V, P = undefined> {
  /** Lets other components find these calls in the mutation cache (e.g. `useIsMutating`); each entry's variables are `{ vars, ticket }`. */
  mutationKey?: MutationKey;
  /**
   * Work done once the call starts but before its request (e.g. a read it needs). The call can still be discarded
   * while this runs; if it is, `mutationFn` is never called. Its result is passed to `mutationFn`.
   */
  prepare?: (vars: V) => Promise<P>;
  mutationFn: (vars: V, prepared: P) => Promise<D>;
  onSuccess?: (data: D, vars: V) => void;
  onError?: (error: Error, vars: V) => void;
}

export interface CallOptions<D, V> {
  onSuccess?: (data: D, vars: V) => void;
  onError?: (error: Error, vars: V) => void;
  /**
   * Called once if this call ends up waiting for the connection: offline when it starts, or the connection going
   * between the click and the request. Not called once the request is sent.
   */
  onPause?: (call: CallHandle) => void;
}

/** One call, returned by `mutate`. */
export interface CallHandle {
  /** Takes back this call only, if it has not been sent: "discarded", "sent" (too late) or "idle" (already over). */
  discard: () => DiscardResult;
}

/**
 * - `"discarded"`: a call was waiting (offline, or not yet started) and will never be sent;
 * - `"sent"`: a request is already on its way, so its outcome will still arrive;
 * - `"idle"`: nothing was pending.
 *
 * Waiting calls are discarded even when another is already sent. Except for `"sent"`, the result is also reset
 * (pending state and error cleared).
 */
export type DiscardResult = "discarded" | "sent" | "idle";

export function useDiscardableMutation<D, V, P = undefined>({ mutationKey, prepare, mutationFn, onSuccess, onError }: DiscardableOptions<D, V, P>) {
  const client = useQueryClient();
  const live = useRef(new Set<Ticket>());
  const latest = useRef<Ticket | undefined>(undefined);
  // Requests actually on their way: TanStack's pending-and-not-paused also covers `prepare`, which can still be discarded.
  const [sending, setSending] = useState(0);
  const m = useMutation<D, Error, Call<V>>({
    // A retry would send again after the ticket was settled, out of reach of discard().
    retry: false,
    mutationKey,
    mutationFn: async ({ vars, ticket }) => {
      // A function, so the check after `prepare` is not narrowed away: discard() can change the state meanwhile.
      const check = () => {
        if (ticket.state === "discarded") throw new Discarded();
      };
      try {
        check();
        let prepared: P;
        try {
          prepared = prepare ? await prepare(vars) : (undefined as P);
        } catch (error) {
          // Taken back while preparing: it ends as discarded, whatever `prepare` did.
          check();
          throw error;
        }
        check();
        ticket.state = "sent";
        ticket.unwatch?.();
        setSending((n) => n + 1);
        try {
          return await mutationFn(vars, prepared);
        } finally {
          setSending((n) => n - 1);
        }
      } finally {
        live.current.delete(ticket);
      }
    },
    onSuccess: (data, { vars }) => onSuccess?.(data, vars),
    onError: (error, { vars }) => {
      if (!(error instanceof Discarded)) onError?.(error, vars);
    },
  });
  const { mutate: inner, reset } = m;

  const settle = (ticket: Ticket) => {
    ticket.state = "discarded";
    ticket.unwatch?.();
    live.current.delete(ticket);
  };

  const mutate = useCallback(
    (vars: V, options?: CallOptions<D, V>): CallHandle => {
      const ticket: Ticket = { state: "waiting" };
      live.current.add(ticket);
      latest.current = ticket;
      const handle: CallHandle = {
        discard: () => {
          if (ticket.state === "sent") return live.current.has(ticket) ? "sent" : "idle";
          if (ticket.state === "discarded") return "idle";
          settle(ticket);
          if (latest.current === ticket) reset();
          return "discarded";
        },
      };
      const onPause = options?.onPause;
      if (onPause) {
        // Watch before starting: an offline start is dispatched as a paused "pending" synchronously.
        const unsubscribe = client.getMutationCache().subscribe((event) => {
          if (event.type !== "updated" || (event.mutation.state.variables as Call<V> | undefined)?.ticket !== ticket) return;
          const { action } = event;
          if (action.type === "success" || action.type === "error") return ticket.unwatch?.();
          if (ticket.state === "waiting" && (action.type === "pause" || (action.type === "pending" && action.isPaused))) {
            ticket.unwatch?.();
            onPause(handle);
          }
        });
        ticket.unwatch = () => {
          ticket.unwatch = undefined;
          unsubscribe();
        };
      }
      inner(
        { vars, ticket },
        {
          onSuccess: (data) => options?.onSuccess?.(data, vars),
          onError: (error) => {
            if (!(error instanceof Discarded)) options?.onError?.(error, vars);
          },
        },
      );
      return handle;
    },
    [client, inner, reset],
  );

  const discard = useCallback((): DiscardResult => {
    let sent = false;
    let discarded = false;
    for (const ticket of live.current) {
      if (ticket.state === "sent") {
        sent = true;
        continue;
      }
      settle(ticket);
      discarded = true;
    }
    if (sent) return "sent";
    reset();
    return discarded ? "discarded" : "idle";
  }, [reset]);

  /** A call is waiting or on its way. Read synchronously, so it holds before a re-render disables a button. */
  const busy = useCallback(() => live.current.size > 0, []);

  return {
    mutate,
    discard,
    busy,
    reset,
    variables: m.variables?.vars,
    error: m.error,
    isPending: m.isPending,
    /** Started while offline: waiting for the connection, not sent, can still be discarded. */
    isPaused: m.isPaused,
    /** A request is on its way and can't be taken back (unlike `isPending`, false while `prepare` runs). */
    isSending: sending > 0,
    isSuccess: m.isSuccess,
    isError: m.isError,
  };
}
