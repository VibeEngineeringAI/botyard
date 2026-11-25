/** Test helper: a route table standing in for the server behind `api.*`. */
import { vi } from "vitest";
import { setFetch } from "../lib/api.ts";

export type Handler = (body: unknown, url: URL, init?: RequestInit) => Response | unknown | Promise<Response | unknown>;

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

/**
 * `routes` maps "METHOD /path" to a handler (a `:param` segment matches any one
 * segment); anything returned that is not a Response is sent as JSON.
 * Unmatched routes answer 404 like a server that lacks the module.
 */
export function mockApi(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const table = Object.entries(routes).map(([key, handler]) => {
    const [method, path] = key.split(" ") as [string, string];
    const re = new RegExp(`^${path.replace(/:[^/]+/g, "[^/]+")}$`);
    return { method, re, handler };
  });
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    const route = table.find((r) => r.method === method && r.re.test(url.pathname));
    if (!route) return Response.json({ error: { code: "not_found", message: `No mock for ${method} ${url.pathname}` } }, { status: 404 });
    const out = await route.handler(body, url, init);
    return out instanceof Response ? out : Response.json(out);
  });
  setFetch(f as unknown as typeof fetch);
  return { calls, writes: () => calls.filter((c) => c.method !== "GET"), fetch: f };
}

export const apiError = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

export function resetFetch() {
  setFetch((...a) => globalThis.fetch(...a));
}
