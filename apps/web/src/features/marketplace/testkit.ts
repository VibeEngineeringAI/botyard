/** Test fixtures and a routed fake fetch for the marketplace tests. */
import type { Bot, MarketplaceItemDetail, MarketplaceItemSummary, PublicInstall } from "@botyard/core";
import type { ItemDetail, MemberState } from "./logic.ts";
import { vi } from "vitest";
import { setFetch } from "../../lib/api.ts";

export interface Call {
  method: string;
  url: URL;
  body: unknown;
}

type Handler = (call: Call) => { status?: number; body: unknown } | undefined;

/** Installs a fake fetch. Handlers are tried in order; the first non-undefined reply wins, else 404. */
export function fakeServer(...handlers: Handler[]) {
  const calls: Call[] = [];
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test.local");
    const call: Call = { method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    for (const h of handlers) {
      const r = h(call);
      if (r) return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found." } }), { status: 404 });
  });
  setFetch(f as unknown as typeof fetch);
  return { calls, fetch: f };
}

export const on =
  (method: string, path: string | RegExp, reply: (call: Call) => { status?: number; body: unknown }): Handler =>
  (call) =>
    call.method === method && (typeof path === "string" ? call.url.pathname === path : path.test(call.url.pathname)) ? reply(call) : undefined;

export const bots: Bot[] = [
  { id: "bot_atlas", name: "Atlas", color: "#3867C8", glyph: "circle" },
  { id: "bot_juno", name: "Juno", color: "#16856B", glyph: "triangle" },
  { id: "bot_wren", name: "Wren", color: "#854FB2", glyph: "hex" },
].map((b) => ({ ...b }) as unknown as Bot);

export function summary(over: Partial<MarketplaceItemSummary> & { id: string }): MarketplaceItemSummary {
  return {
    type: "skill",
    name: over.id,
    publisher: "Botyard",
    description: `About ${over.id}`,
    version: "1.0.0",
    categories: [],
    icon: { glyph: "circle", color: "#336699" },
    source: "builtin",
    installedOn: null,
    ...over,
  };
}

export function detail(over: Partial<ItemDetail> & { id: string }): ItemDetail {
  return {
    type: "skill",
    name: over.id,
    publisher: "Botyard",
    description: `About ${over.id}`,
    version: "1.0.0",
    categories: [],
    icon: { glyph: "circle", color: "#336699" },
    readme: "",
    permissions: [],
    tools: [],
    secrets: [],
    source: "builtin",
    ...over,
  };
}

export function install(over: Partial<PublicInstall> & { itemId: string }): PublicInstall {
  return { id: over.itemId, type: "skill", version: "1.0.0", botIds: "all", installedAt: 1, updatedAt: 1, secretNames: [], ...over };
}

/** Bundle members as loaded; `missing` ids answered 404. */
export function loadedMembers(members: ItemDetail[], missing: string[] = []): MemberState {
  return { status: "ready", byId: new Map(members.map((m) => [m.id, m])), missing };
}

/** The last request that was not a read (installs refetch their grants after every change). */
export const lastWrite = (server: { calls: Call[] }) => server.calls.filter((c) => c.method !== "GET").at(-1);

/** Replies to `GET /api/installs/:itemId/grants` with a server report (see logic.ts `InstallGrants`). */
export const grantsRoute = (itemId: string, reply: (call: Call) => { status?: number; body: unknown }) => on("GET", `/api/installs/${itemId}/grants`, reply);
