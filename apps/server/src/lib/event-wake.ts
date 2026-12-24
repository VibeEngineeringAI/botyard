import { networkInterfaces } from "node:os";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HttpError } from "../context.ts";
import { isWake, type SharedEventBus, type Wake } from "./events.ts";
import type { SecretKeyring } from "./secrets.ts";

/** Where one server process wakes another after sharing an event with it. */
export const WAKE_PATH = "/internal/events/wake";
const SIGNATURE_HEADER = "x-botyard-signature";
const PURPOSE = "events.wake";
const MAX_BODY = 64 * 1024;
/** A wake-up signed longer ago than this (or this far in the future) is refused, so a captured one cannot be replayed later. */
const MAX_AGE_MS = 60_000;
const SEND_TIMEOUT_MS = 2_000;

/**
 * This process's address for wake-ups from the others: BOTYARD_PEER_URL, or the first
 * non-internal IPv4 address with the listening port (the pod IP in Kubernetes). Undefined
 * when BOTYARD_PEER_URL is "off" or no address is found; peers then poll for its sake.
 */
export function peerUrl(env: Record<string, string | undefined>, port: number, interfaces = networkInterfaces()): string | undefined {
  const setting = env.BOTYARD_PEER_URL?.trim();
  if (setting === "off") return undefined;
  if (setting) {
    let url: URL;
    try {
      url = new URL(setting);
    } catch {
      throw new Error(`BOTYARD_PEER_URL must be an http(s) address other server processes can reach, or "off", not "${setting}".`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`BOTYARD_PEER_URL must start with http:// or https://, not "${setting}".`);
    }
    return setting.replace(/\/+$/, "");
  }
  for (const list of Object.values(interfaces)) {
    for (const address of list ?? []) {
      if (address.family === "IPv4" && !address.internal) return `http://${address.address}:${port}`;
    }
  }
  return undefined;
}

/** Sends a signed wake-up; true when the peer accepted it. */
export function wakeSender(secrets: SecretKeyring, now: () => number, fetcher: typeof fetch = fetch) {
  return async (url: string, wake: Wake): Promise<boolean> => {
    const body = JSON.stringify({ ...wake, at: now() });
    const response = await fetcher(url + WAKE_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", [SIGNATURE_HEADER]: secrets.sign(PURPOSE, body) },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.status === 204;
  };
}

/** Goes before handleWake: refuses a larger body as it streams in, before anything is verified. */
export const wakeBodyLimit = bodyLimit({
  maxSize: MAX_BODY,
  onError: () => {
    throw new HttpError(413, "body_too_large", "The request is too large.");
  },
});

/** Handles `POST /internal/events/wake`: checks the signature and age, then hands the wake-up to the bus. */
export async function handleWake(c: Context, bus: SharedEventBus, secrets: SecretKeyring, now: () => number): Promise<Response> {
  const body = await c.req.text();
  const signature = c.req.header(SIGNATURE_HEADER);
  if (!signature || !secrets.verify(PURPOSE, body, signature)) {
    throw new HttpError(403, "invalid_signature", "This request is not signed by another server process of this workspace.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new HttpError(400, "invalid_body", "The request body is not valid JSON.");
  }
  const at = (parsed as { at?: unknown } | null)?.at;
  if (typeof at !== "number" || Math.abs(now() - at) > MAX_AGE_MS) {
    throw new HttpError(403, "invalid_signature", "This request was signed too long ago. Check that the servers' clocks agree.");
  }
  if (!isWake(parsed)) throw new HttpError(400, "invalid_body", "The request body is not a valid wake-up.");
  bus.receiveWake({ from: parsed.from, keys: parsed.keys });
  return c.body(null, 204);
}
