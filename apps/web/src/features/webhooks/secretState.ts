/**
 * What this tab knows about each endpoint's signing secret, shared by every
 * view of the endpoint and kept across navigation. It never holds a secret.
 *
 * - Rotations in flight are facts about the endpoint, not about whoever is
 *   signed in, so they are tracked per endpoint for the life of the tab and
 *   survive sign-out and account switches: a request already sent can still
 *   land on the server.
 * - Doubt ("the secret may have changed") and the generation a shown secret is
 *   valid under are kept per person and endpoint, and dropped on sign-out.
 *   Generations come from one counter that never restarts, so a late answer
 *   about an old secret can never match a newer one.
 *
 * A view may use a secret it was shown only while its generation is current,
 * there is no doubt, and no rotation of the endpoint is in flight. The server
 * applies concurrent rotations in an order this tab cannot see, so a rotation
 * that was in flight at the same time as another never counts as the current
 * secret, whichever answered first.
 */
import { onSignedOut } from "../../lib/session.ts";

export type SecretDoubt = "unknown" | "rejected";
export interface SecretState {
  /** Changes whenever a secret shown earlier may have stopped being the endpoint's current one. */
  generation: number;
  /** Rotations of this endpoint sent from this tab, by anyone, that have not answered yet. */
  pending: number;
  doubt?: SecretDoubt;
}
/**
 * How a rotation ended. "shown": the server answered with the new secret and the
 * view that asked is showing it. "unseen": it answered with a secret no view can
 * show (the page was left, or the account changed). "refused": it answered with
 * an error before changing anything. "unknown": there is no telling.
 */
export type RotationEnd = "shown" | "unseen" | "refused" | "unknown";

export const NO_SECRET_STATE: SecretState = Object.freeze({ generation: 0, pending: 0 });

const flights = new Map<string, Map<number, { overlapped: boolean }>>(); // by endpoint id
const views = new Map<string, { generation: number; doubt?: SecretDoubt }>(); // by person and endpoint
const snapshots = new Map<string, SecretState>();
const listeners = new Set<() => void>();
let counter = 0;
/**
 * The generation of a view nothing is known about yet, such as a new
 * endpoint's first secret. Renewed on sign-out, so a late answer about a
 * secret shown before it cannot match a view made after it.
 */
let blank: SecretState = NO_SECRET_STATE;
const keyOf = (userId: string, endpointId: string) => JSON.stringify([userId, endpointId]);
const endpointOf = (key: string) => (JSON.parse(key) as [string, string])[1];

function emit(): void {
  snapshots.clear();
  for (const l of listeners) l();
}

export function secretState(userId: string, endpointId: string): SecretState {
  const key = keyOf(userId, endpointId);
  let snap = snapshots.get(key);
  if (!snap) {
    const v = views.get(key);
    const pending = flights.get(endpointId)?.size ?? 0;
    snap = !v && !pending ? blank : { generation: v?.generation ?? blank.generation, pending, ...(v?.doubt ? { doubt: v.doubt } : {}) };
    snapshots.set(key, snap);
  }
  return snap;
}

export function subscribeSecretState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Records a rotation about to be sent; returns its flight id for `endRotation`. */
export function beginRotation(endpointId: string): number {
  let inFlight = flights.get(endpointId);
  if (!inFlight) flights.set(endpointId, (inFlight = new Map()));
  const overlapped = inFlight.size > 0;
  for (const f of inFlight.values()) f.overlapped = true;
  inFlight.set(++counter, { overlapped });
  emit();
  return counter;
}

/**
 * Settles a rotation sent by `userId`. Returns the generation its secret may be
 * shown under, or null when it is not known to be the current secret.
 */
export function endRotation(userId: string, endpointId: string, flight: number, end: RotationEnd): number | null {
  const inFlight = flights.get(endpointId);
  const f = inFlight?.get(flight);
  if (!inFlight || !f) return null;
  inFlight.delete(flight);
  if (!inFlight.size) flights.delete(endpointId);
  let result: number | null = null;
  if (end === "shown" && !f.overlapped) {
    result = ++counter;
    // Everyone else who saw an earlier secret of this endpoint in this tab: it is superseded.
    for (const [key, v] of views) if (endpointOf(key) === endpointId) views.set(key, { generation: result, ...(v.doubt ? { doubt: "unknown" as const } : {}) });
    views.set(keyOf(userId, endpointId), { generation: result });
  } else if (end !== "refused") {
    const generation = ++counter;
    for (const key of views.keys()) if (endpointOf(key) === endpointId) views.set(key, { generation, doubt: "unknown" });
    views.set(keyOf(userId, endpointId), { generation, doubt: "unknown" });
  }
  emit();
  return result;
}

/** A test signed with the secret of `generation` was refused: unless something newer is known, that secret is not current. */
export function markSecretRejected(userId: string, endpointId: string, generation: number): void {
  const key = keyOf(userId, endpointId);
  if ((views.get(key)?.generation ?? blank.generation) !== generation) return;
  views.set(key, { generation: ++counter, doubt: "rejected" });
  emit();
}

/** Drops what signed-in people knew. Rotations still in flight stay tracked: they can still land. */
export function forgetSecretStates(): void {
  views.clear();
  blank = Object.freeze({ generation: ++counter, pending: 0 });
  emit();
}
onSignedOut(forgetSecretStates);

/** Test-only: forget everything, including rotations in flight. */
export function resetSecretStatesForTests(): void {
  flights.clear();
  forgetSecretStates();
}
