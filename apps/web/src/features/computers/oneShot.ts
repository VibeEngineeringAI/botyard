/**
 * Options for a computer action the user starts by hand (start, stop, snapshot,
 * run a command, save the policy).
 *
 * TanStack Query's default `networkMode: "online"` pauses a mutation while the
 * browser is offline and sends it when the connection returns, even after the
 * dialog that started it was cancelled and closed (`reset()` only detaches the
 * observer; the paused mutation stays in the cache and is resumed). For a
 * one-time action that is wrong: the user must see what happened now, and any
 * retry must be theirs. With `"always"` the request is tried at once; offline it
 * fails with the API's "Could not reach the Botyard server" error, and nothing
 * is queued to run later.
 */
export const oneShot = { networkMode: "always", retry: false } as const;
