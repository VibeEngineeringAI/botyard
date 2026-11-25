import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, errorMessage, setFetch } from "./api.ts";
import { setApiBaseUrl, setApiToken } from "./connection.ts";

function mockFetch(response: () => Response | Promise<Response>) {
  const f = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response());
  setFetch(f as unknown as typeof fetch);
  return f;
}

afterEach(() => {
  setFetch((...a) => globalThis.fetch(...a));
});

describe("api client", () => {
  it("uses the base URL, query string and bearer token", async () => {
    setApiBaseUrl("https://botyard.example.com/");
    setApiToken("tok_123");
    const f = mockFetch(() => Response.json({ items: [], cursor: "c2" }));
    const res = await api.conversations.messages("conv 1", { latest: true, limit: 50, cursor: "c1" });
    expect(res).toEqual({ items: [], cursor: "c2" });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://botyard.example.com/api/conversations/conv%201/messages?latest=1&limit=50&cursor=c1");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer tok_123");
    expect(init!.method).toBe("GET");
  });

  it("is same-origin with no token by default", async () => {
    const f = mockFetch(() => Response.json({ items: [] }));
    await api.bots.list();
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("/api/bots");
    expect((init!.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("sends JSON bodies", async () => {
    const f = mockFetch(() => Response.json({ ok: true }));
    await api.conversations.answerApproval("c1", { toolCallId: "t1", approved: false, reason: "no" });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("/api/conversations/c1/approvals");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init!.body as string)).toEqual({ toolCallId: "t1", approved: false, reason: "no" });
  });

  it("parses { error: { code, message } } into ApiError", async () => {
    mockFetch(() => Response.json({ error: { code: "turn_in_progress", message: "A bot is already answering." } }, { status: 409 }));
    const err = await api.conversations.get("c1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: "turn_in_progress", message: "A bot is already answering." });
    expect(errorMessage(err)).toBe("A bot is already answering.");
  });

  it("gives a plain sentence for a bare 404 and 401", async () => {
    mockFetch(() => new Response("Not Found", { status: 404 }));
    const nf = (await api.routines.list().catch((e: unknown) => e)) as ApiError;
    expect(nf.isNotFound).toBe(true);
    expect(nf.message).toMatch(/isn't available/);
    mockFetch(() => new Response("", { status: 401 }));
    const ua = (await api.health().catch((e: unknown) => e)) as ApiError;
    expect(ua.isUnauthorized).toBe(true);
    expect(ua.message).toMatch(/API token/);
  });

  it("treats a proxy's 502 as an unreachable server", async () => {
    mockFetch(() => new Response("Bad Gateway", { status: 502 }));
    const err = (await api.bots.list().catch((e: unknown) => e)) as ApiError;
    expect(err).toMatchObject({ status: 502, code: "unavailable" });
    expect(err.message).toMatch(/Couldn't reach/);
  });

  it("reports an unreachable server as a network ApiError", async () => {
    mockFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    const err = (await api.computers.list().catch((e: unknown) => e)) as ApiError;
    expect(err.isNetwork).toBe(true);
    expect(err.message).toMatch(/Could not reach/);
  });

  it("covers every route group in the contract", () => {
    expect(Object.keys(api).sort()).toEqual(
      ["bots", "computers", "conversations", "coordinator", "health", "hooks", "marketplace", "providers", "routines", "settings", "webhooks"].sort(),
    );
  });
});
