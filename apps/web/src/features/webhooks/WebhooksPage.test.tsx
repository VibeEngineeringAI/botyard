import { QueryClient } from "@tanstack/react-query";
import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, PublicWebhookEndpoint, Routine } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, fakeApi } from "../computers/testApi.ts";
import { qk } from "../../lib/queryKeys.ts";
import { type Lookup, lookupOf, targetSummary, WebhooksPage } from "./WebhooksPage.tsx";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const atlas = { id: "b_atlas", name: "Atlas", role: "Research", color: "#3867C8", glyph: "circle", computer: { enabled: true } } as Bot;
const digest = { id: "rtn_1", name: "Daily digest", botId: "b_atlas", prompt: "", enabled: true, createdAt: 0, updatedAt: 0, trigger: { type: "manual" } } as Routine;
const endpoint = (id: string, target: PublicWebhookEndpoint["target"]): PublicWebhookEndpoint => ({
  id, name: id, url: `http://localhost/hooks/${id}`, hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0,
  signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target,
});
const toBot = endpoint("to_bot", { type: "bot", botId: "b_atlas", promptTemplate: "{{payload}}" });
const toRoutine = endpoint("to_routine", { type: "routine", routineId: "rtn_1" });
const ready = <T extends { id: string }>(...items: T[]): Lookup<T> => ({ state: "ready", byId: new Map(items.map((x) => [x.id, x])), absent: "deleted" });

describe("targetSummary", () => {
  it("names live targets once the lookups load", () => {
    expect(targetSummary(toBot, ready(atlas), ready(digest))).toBe("Atlas · direct prompt");
    expect(targetSummary(toRoutine, ready(atlas), ready(digest))).toBe("Atlas · Daily digest");
  });

  it("calls a target missing only when its list loaded without it", () => {
    expect(targetSummary(toBot, ready<Bot>(), ready(digest))).toBe("Deleted bot · direct prompt");
    expect(targetSummary(toRoutine, ready(atlas), ready<Routine>())).toBe("Missing routine");
  });

  it("does not call a target deleted while its lookup is pending or failed", () => {
    expect(targetSummary(toBot, { state: "loading" }, ready(digest))).toBe("Bot · loading name… · direct prompt");
    expect(targetSummary(toBot, { state: "failed" }, ready(digest))).toBe("Bot · name unavailable · direct prompt");
    expect(targetSummary(toRoutine, ready(atlas), { state: "loading" })).toBe("Routine · loading name…");
    expect(targetSummary(toRoutine, ready(atlas), { state: "failed" })).toBe("Routine · name unavailable");
    // The routine is known; only its bot's name is not.
    expect(targetSummary(toRoutine, { state: "failed" }, ready(digest))).toBe("Daily digest");
  });

  it("does not call a target missing from a list older than the endpoints deleted", () => {
    const byId = new Map<string, Bot>();
    expect(targetSummary(toBot, { state: "ready", byId, absent: "loading" }, ready(digest))).toBe("Bot · loading name… · direct prompt");
    expect(targetSummary(toBot, { state: "ready", byId, absent: "failed" }, ready(digest))).toBe("Bot · name unavailable · direct prompt");
    expect(targetSummary(toRoutine, ready(atlas), { state: "ready", byId: new Map(), absent: "failed" })).toBe("Routine · name unavailable");
  });

  it("trusts a missing id only from a list fetched since the endpoints, and not refetching", () => {
    const byId = new Map([[atlas.id, atlas]]);
    const q = { data: { items: [atlas] }, isError: false, isFetching: false, dataUpdatedAt: 200 };
    expect(lookupOf(q, byId, 100)).toEqual({ state: "ready", byId, absent: "deleted" });
    // A later failed refetch does not undo a fetch made after the endpoints.
    expect(lookupOf({ ...q, isError: true }, byId, 100)).toMatchObject({ absent: "deleted" });
    expect(lookupOf({ ...q, isFetching: true }, byId, 100)).toMatchObject({ absent: "loading" });
    expect(lookupOf(q, byId, 300)).toMatchObject({ absent: "loading" });
    expect(lookupOf({ ...q, isError: true }, byId, 300)).toMatchObject({ absent: "failed" });
    expect(lookupOf({ data: undefined, isError: true, isFetching: false, dataUpdatedAt: 0 }, byId, 0)).toEqual({ state: "failed" });
    expect(lookupOf({ data: undefined, isError: false, isFetching: true, dataUpdatedAt: 0 }, byId, 0)).toEqual({ state: "loading" });
  });
});

describe("WebhooksPage endpoint list", () => {
  it("shows unavailable names, not deleted targets, when the bot and routine lookups fail", async () => {
    fakeApi({
      "GET /api/webhooks": { items: [toBot, toRoutine] },
      "GET /api/bots": apiError(500, "internal", "Something went wrong."),
      "GET /api/routines": apiError(500, "internal", "Something went wrong."),
      "GET /api/users": { items: [] },
    });
    renderWithProviders(<WebhooksPage />);
    expect(await screen.findByText(/Bot · name unavailable · direct prompt/)).toBeTruthy();
    expect(await screen.findByText(/Routine · name unavailable/)).toBeTruthy();
    expect(screen.queryByText(/Deleted bot|Missing routine/)).toBeNull();
  });

  it("shows loading names while the lookups are pending", async () => {
    const routes = fakeApi({ "GET /api/webhooks": { items: [toBot, toRoutine] }, "GET /api/users": { items: [] } });
    const answer = routes.fetch.getMockImplementation()!;
    setFetch(((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://test").pathname;
      return path === "/api/bots" || path === "/api/routines" ? new Promise<Response>(() => {}) : answer(input, init);
    }) as typeof fetch);
    renderWithProviders(<WebhooksPage />);
    expect(await screen.findByText(/Bot · loading name… · direct prompt/)).toBeTruthy();
    expect(screen.getByText(/Routine · loading name…/)).toBeTruthy();
    expect(screen.queryByText(/Deleted bot|Missing routine/)).toBeNull();
  });

  it("labels targets that really are gone", async () => {
    fakeApi({
      "GET /api/webhooks": { items: [toBot, toRoutine] },
      "GET /api/bots": { items: [] },
      "GET /api/routines": { items: [] },
      "GET /api/users": { items: [] },
    });
    renderWithProviders(<WebhooksPage />);
    expect(await screen.findByText(/Deleted bot · direct prompt/)).toBeTruthy();
    expect(await screen.findByText(/Missing routine/)).toBeTruthy();
  });

  describe("with bot and routine lists cached before a newer endpoint", () => {
    const cached = () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
      client.setQueryData(qk.bots.list, { items: [] }, { updatedAt: 1 });
      client.setQueryData(qk.routines.list, { items: [] }, { updatedAt: 1 });
      return client;
    };

    it("fetches them again and names the new targets", async () => {
      const api = fakeApi({
        "GET /api/webhooks": { items: [toBot, toRoutine] },
        "GET /api/bots": { items: [atlas] },
        "GET /api/routines": { items: [digest] },
        "GET /api/users": { items: [] },
      });
      renderWithProviders(<WebhooksPage />, cached());
      expect(await screen.findByText(/Atlas · direct prompt/)).toBeTruthy();
      expect(await screen.findByText(/Atlas · Daily digest/)).toBeTruthy();
      expect(api.calls.filter((c) => c.path === "/api/bots")).toHaveLength(1);
      expect(screen.queryByText(/Deleted bot|Missing routine/)).toBeNull();
    });

    it("shows names unavailable, not deleted, when that refetch fails, and does not retry in a loop", async () => {
      const api = fakeApi({
        "GET /api/webhooks": { items: [toBot, toRoutine] },
        "GET /api/bots": apiError(500, "internal", "Something went wrong."),
        "GET /api/routines": apiError(500, "internal", "Something went wrong."),
        "GET /api/users": { items: [] },
      });
      renderWithProviders(<WebhooksPage />, cached());
      expect(await screen.findByText(/Bot · name unavailable · direct prompt/)).toBeTruthy();
      expect(await screen.findByText(/Routine · name unavailable/)).toBeTruthy();
      expect(screen.queryByText(/Deleted bot|Missing routine/)).toBeNull();
      await new Promise((r) => setTimeout(r, 50));
      expect(api.calls.filter((c) => c.path === "/api/bots")).toHaveLength(1);
      expect(api.calls.filter((c) => c.path === "/api/routines")).toHaveLength(1);
    });

    it("calls the targets gone when the fresh lists still lack them", async () => {
      fakeApi({
        "GET /api/webhooks": { items: [toBot, toRoutine] },
        "GET /api/bots": { items: [] },
        "GET /api/routines": { items: [] },
        "GET /api/users": { items: [] },
      });
      renderWithProviders(<WebhooksPage />, cached());
      await waitFor(() => expect(screen.getByText(/Deleted bot · direct prompt/)).toBeTruthy());
      expect(screen.getByText(/Missing routine/)).toBeTruthy();
    });
  });
});
