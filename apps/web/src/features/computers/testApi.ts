/** Test-only: a fake API behind `setFetch`, routed by "METHOD /path" (query string ignored). */
import { vi } from "vitest";
import { setFetch } from "../../lib/api.ts";

export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}
type Handler = (req: FakeRequest) => unknown;

export function fakeApi(routes: Record<string, Handler | unknown>) {
  const calls: FakeRequest[] = [];
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const method = init?.method ?? "GET";
    const req: FakeRequest = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(req);
    const key = `${method} ${url.pathname}`;
    if (!(key in routes)) return Response.json({ error: { code: "not_found", message: `No fake for ${key}` } }, { status: 404 });
    const h = routes[key];
    const out = typeof h === "function" ? (h as Handler)(req) : h;
    return out instanceof Response ? out : Response.json(out);
  });
  setFetch(f as unknown as typeof fetch);
  return { calls, fetch: f, routes };
}

export function apiError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}
