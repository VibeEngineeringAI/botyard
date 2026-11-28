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
import { useMutation } from "@tanstack/react-query";
import { useCallback, useRef } from "react";

/** The error a discarded call ends with. Never shown: `onError` is not called for it. */
export class Discarded extends Error {
  constructor() {
    super("Discarded before it was sent.");
    this.name = "Discarded";
  }
}

interface Ticket {
  state: "waiting" | "sent" | "discarded";
}

interface Call<V> {
  vars: V;
  ticket: Ticket;
}

export interface DiscardableOptions<D, V> {
  mutationFn: (vars: V) => Promise<D>;
  onSuccess?: (data: D, vars: V) => void;
  onError?: (error: Error, vars: V) => void;
}

export interface CallOptions<D, V> {
  onSuccess?: (data: D, vars: V) => void;
  onError?: (error: Error, vars: V) => void;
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

export function useDiscardableMutation<D, V>({ mutationFn, onSuccess, onError }: DiscardableOptions<D, V>) {
  const live = useRef(new Set<Ticket>());
  const m = useMutation<D, Error, Call<V>>({
    // A retry would send again after the ticket was settled, out of reach of discard().
    retry: false,
    mutationFn: async ({ vars, ticket }) => {
      if (ticket.state === "discarded") throw new Discarded();
      ticket.state = "sent";
      try {
        return await mutationFn(vars);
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

  const mutate = useCallback(
    (vars: V, options?: CallOptions<D, V>) => {
      const ticket: Ticket = { state: "waiting" };
      live.current.add(ticket);
      inner(
        { vars, ticket },
        {
          onSuccess: (data) => options?.onSuccess?.(data, vars),
          onError: (error) => {
            if (!(error instanceof Discarded)) options?.onError?.(error, vars);
          },
        },
      );
    },
    [inner],
  );

  const discard = useCallback((): DiscardResult => {
    let sent = false;
    let discarded = false;
    for (const ticket of live.current) {
      if (ticket.state === "sent") {
        sent = true;
        continue;
      }
      ticket.state = "discarded";
      discarded = true;
      live.current.delete(ticket);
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
    isSuccess: m.isSuccess,
    isError: m.isError,
  };
}
