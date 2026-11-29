/**
 * Node's `requestTimeout` (5 minutes by default) closes any connection whose request body has not fully
 * arrived by then, which cuts off a multi-GB Library upload over an ordinary connection. The server turns
 * it off (`requestTimeout: 0`) and puts the same deadline back here on every request but the exempt ones.
 * Downloads are not affected either way: a GET has arrived as soon as its headers have.
 */
import type { IncomingMessage, Server, ServerResponse } from "node:http";

/** Node's default `requestTimeout`. */
export const REQUEST_TIMEOUT_MS = 300_000;
/** How long request headers may take to arrive. Set explicitly: `requestTimeout: 0` would otherwise turn it off too. */
export const HEADERS_TIMEOUT_MS = 60_000;

export function requestDeadline(server: Server, options: { ms?: number; exempt: (method: string, path: string) => boolean }): void {
  const ms = options.ms ?? REQUEST_TIMEOUT_MS;
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    if (req.complete) return;
    // Answered before its body arrived (a refusal, or an exempt upload turned away): nothing will read
    // the rest, so the connection is closed rather than left waiting on a body that may never come.
    res.once("finish", () => {
      if (!req.complete) req.socket.destroy();
    });
    // Plain string handling: this runs on unauthenticated input before any router, and must not throw.
    const target = req.url ?? "/";
    const path = target.split("?", 1)[0] ?? "/";
    if (options.exempt(req.method ?? "GET", path)) return;
    const timer = setTimeout(() => {
      // As Node does when its own deadline passes: the request is given up and its connection closed.
      if (!req.complete) req.socket.destroy();
    }, ms);
    timer.unref();
    const clear = () => clearTimeout(timer);
    req.once("end", clear);
    req.once("close", clear);
  });
}
