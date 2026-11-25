/** Test helper: a route table standing in for the server behind `api.*`. */
import { vi } from "vitest";
import { setFetch } from "../../lib/api.ts";

export type Handler = (body: unknown, url: URL) => Response | unknown;

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** `routes` maps "METHOD /path" to a handler; anything returned that is not a Response is sent as JSON. */
export function mockApi(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return Response.json({ error: { code: "not_found", message: `No mock for ${method} ${url.pathname}` } }, { status: 404 });
    const out = handler(body, url);
    return out instanceof Response ? out : Response.json(out);
  });
  setFetch(f as unknown as typeof fetch);
  return { calls, writes: () => calls.filter((c) => c.method !== "GET") };
}

export const apiError = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

export function resetFetch() {
  setFetch((...a) => globalThis.fetch(...a));
}
