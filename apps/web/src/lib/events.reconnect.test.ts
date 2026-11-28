import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceEvent } from "@botyard/core";
import { authedFetch, getFetch, setFetch } from "./api.ts";
import { dispatchWorkspaceEvent, eventStreamOpen, resetWorkingBots, restartEventStream, subscribeEvents, useWorkingBots, useWorkspaceEvents } from "./events.ts";
import { onAppWake } from "./native.ts";
import { createQueryClient } from "./queryClient.ts";

// Simulated time: the bugs these cover only show after minutes.
const enc = new TextEncoder();
const MINUTE = 60_000;
const STALL = 45_000;

type Conn = { signal: AbortSignal; send(text: string): void; end(): void; freeze(): void };
type Reply =
  | "fail" // network error
  | "unavailable" // HTTP 503
  | "hang" // no response until aborted
  | "deaf" // no response ever, abort ignored (some native fetches)
  | "silent" // headers, then nothing until aborted
  | "deafSilent" // headers, then nothing, abort ignored
  | "live" // ready, then a ping every 20 s
  | "dropped"; // ready, then closed

/**
 * A fake `/api/events` whose n-th connection behaves as `script(n)` says
 * (0-based). Other requests go to `other`, or fail the test.
 */
function serve(script: (n: number) => Reply | Promise<Reply>, other?: (path: string) => Promise<Response>) {
  const conns: Conn[] = [];
  /** Bodies of responses the client cancelled. */
  const cancelled: number[] = [];
  setFetch(async (input, init) => {
    const path = new URL(String(input), location.href).pathname;
    if (path !== "/api/events") {
      if (!other) throw new Error(`unexpected request: ${path}`);
      return other(path);
    }
    const signal = init!.signal!;
    const n = conns.length;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let ping: ReturnType<typeof setInterval> | undefined;
    const conn: Conn = {
      signal,
      send: (text) => controller.enqueue(enc.encode(text)),
      end: () => (clearInterval(ping), controller.close()),
      // The network went away without a reset: nothing more arrives, nothing ends.
      freeze: () => clearInterval(ping),
    };
    conns.push(conn);
    const reply = await script(n);
    if (reply === "fail") throw new TypeError("Failed to fetch");
    if (reply === "unavailable") return new Response("{}", { status: 503 });
    if (reply === "hang") {
      // A request sent while offline that never gets an answer.
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
    if (reply === "deaf") return new Promise<Response>(() => {});
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        if (reply === "deafSilent") return;
        signal.addEventListener("abort", () => (clearInterval(ping), c.error(signal.reason)));
        if (reply === "silent") return;
        c.enqueue(enc.encode("event: ready\ndata: {}\n\n"));
        if (reply === "dropped") return void c.close();
        ping = setInterval(() => c.enqueue(enc.encode("event: ping\ndata: {}\n\n")), 20_000);
      },
      cancel: () => {
        clearInterval(ping);
        cancelled.push(n);
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  return Object.assign(conns, { cancelled });
}

const original = getFetch();
let unmount: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  resetWorkingBots();
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  setFetch(original);
  vi.useRealTimers();
});

function mount() {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const view = renderHook(() => useWorkspaceEvents(), {
    wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
  });
  unmount = view.unmount;
  /** Full refetches (`invalidateQueries()` with no filter), the recovery after a gap. */
  const refetchAlls = () => invalidate.mock.calls.filter((c) => c.length === 0).length;
  return { refetchAlls };
}

const live = (conn: Conn) => !conn.signal.aborted;

it("replaces a stream that went silent without the browser noticing, and refetches once", async () => {
  const conns = serve(() => "live");
  const { refetchAlls } = mount();
  const offWake = onAppWake(() => restartEventStream());
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(eventStreamOpen()).toBe(true);
    // The route drops for a few seconds without the browser seeing an `offline`; the socket dies
    // without a reset, so the reader just waits. Only a stray `online` wake-up arrives.
    conns[0]!.freeze();
    await vi.advanceTimersByTimeAsync(5000);
    window.dispatchEvent(new Event("online"));
    // The stream heard from the server under 45 s ago, so the wake alone does not restart it…
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    // …but the watchdog does, once, and the new stream stays up.
    expect(conns).toHaveLength(2);
    expect(live(conns[0]!)).toBe(false);
    expect(live(conns[1]!)).toBe(true);
    expect(eventStreamOpen()).toBe(true);
    expect(refetchAlls()).toBe(1);

    const got: WorkspaceEvent[] = [];
    const off = subscribeEvents((e) => got.push(e));
    conns[1]!.send(`data: ${JSON.stringify({ type: "bot.changed", botId: "b1" })}\n\n`);
    await vi.advanceTimersByTimeAsync(0);
    off();
    expect(got).toEqual([{ type: "bot.changed", botId: "b1" }]);
  } finally {
    offWake();
  }
});

it("gives up on a request that never gets a response and on a response that never sends a byte", async () => {
  // The server closes; the next request goes out while offline; the one after gets headers through a dead link.
  const conns = serve((n) => (n === 1 ? "hang" : n === 2 ? "silent" : "live"));
  const { refetchAlls } = mount();
  await vi.advanceTimersByTimeAsync(1000);
  conns[0]!.end();
  await vi.advanceTimersByTimeAsync(15 * MINUTE);
  expect(conns).toHaveLength(4);
  expect(conns.slice(1, 3).every((c) => !live(c))).toBe(true);
  expect(live(conns[3]!)).toBe(true);
  expect(eventStreamOpen()).toBe(true);
  // Once when the silent response looked open, once when the live one did: both followed a gap.
  expect(refetchAlls()).toBe(2);
});

it("refetches once when the first handshakes fail and a later one connects", async () => {
  const conns = serve((n) => (n < 3 ? "fail" : "live"));
  const { refetchAlls } = mount();
  // Backoff 1 s, 2 s, 4 s (±25%).
  await vi.advanceTimersByTimeAsync(10_000);
  expect(conns).toHaveLength(4);
  expect(eventStreamOpen()).toBe(true);
  expect(refetchAlls()).toBe(1);
  await vi.advanceTimersByTimeAsync(15 * MINUTE);
  expect(conns).toHaveLength(4);
  expect(refetchAlls()).toBe(1);
});

it("does not refetch everything when the first handshake succeeds", async () => {
  const conns = serve(() => "live");
  const { refetchAlls } = mount();
  await vi.advanceTimersByTimeAsync(15 * MINUTE);
  expect(conns).toHaveLength(1);
  expect(refetchAlls()).toBe(0);
});

it.each([false, true])("reconnects once when coming back to the foreground after the OS froze the stream (forced=%s)", async (forced) => {
  const conns = serve(() => "live");
  const { refetchAlls } = mount();
  // As the app shell wires it: native shells force the restart.
  const offWake = onAppWake(() => restartEventStream(forced));
  const setVisibility = (state: "hidden" | "visible") => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  };
  try {
    await vi.advanceTimersByTimeAsync(1000);
    setVisibility("hidden");
    conns[0]!.freeze();
    // The process is suspended: no timers run while ten minutes pass.
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    // Then it all lands at once: visible, the network, a direct restart, and the overdue watchdog.
    setVisibility("visible");
    window.dispatchEvent(new Event("online"));
    restartEventStream(forced);
    await vi.advanceTimersByTimeAsync(0);
    restartEventStream(forced);
    await vi.advanceTimersByTimeAsync(3000);
    // A late network event, past the wake de-duplication window.
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(conns).toHaveLength(2);
    expect(live(conns[1]!)).toBe(true);
    expect(refetchAlls()).toBe(1);

    // Quick tab switches while the stream is healthy restart nothing.
    for (let i = 0; i < 5; i++) {
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(1000);
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(conns).toHaveLength(2);
    expect(refetchAlls()).toBe(1);
  } finally {
    offWake();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  }
});

it("backs off when the server keeps dropping the stream right after it opens", async () => {
  // What a tab sees when other tabs of the same session keep taking its slot.
  const conns = serve(() => "dropped");
  mount();
  await vi.advanceTimersByTimeAsync(15 * MINUTE);
  // 1, 2, 4, 8, 16 s, then every ~30 s: about 35 connections, not one a second.
  expect(conns.length).toBeGreaterThan(20);
  expect(conns.length).toBeLessThan(45);
});

it("starts backoff over after a connection that lasted", async () => {
  let n = 0;
  const conns = serve(() => (n++ < 6 ? "dropped" : "live"));
  mount();
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(conns).toHaveLength(7);
  // A server restart after a long-lived connection: reconnect within about a second, not 30.
  conns[6]!.end();
  await vi.advanceTimersByTimeAsync(1300);
  expect(conns).toHaveLength(8);
});

it("asks the server about conversations still shown as working after a gap, and only those", async () => {
  resetWorkingBots();
  const asked: string[] = [];
  let answerC3!: () => void;
  const conns = serve(
    () => "live",
    async (path) => {
      asked.push(path);
      const json = (body: unknown, status = 200) => Response.json(body, { status });
      if (path === "/api/conversations/c1/turn") return json({ active: false }); // its end event was lost
      if (path === "/api/conversations/c2/turn") return json({ active: true, botId: "b2" });
      if (path === "/api/conversations/gone/turn") return json({ error: { code: "not_found", message: "Not found." } }, 404);
      if (path === "/api/conversations/c3/turn") {
        await new Promise<void>((r) => (answerC3 = r));
        return json({ active: true, botId: "b3" });
      }
      // The full refetch after the gap finds no mounted queries in this test: anything else is an extra request.
      throw new Error(`unexpected request: ${path}`);
    },
  );
  mount();
  const shown = (id: string) => [...renderHook(() => useWorkingBots(id)).result.current];
  await vi.advanceTimersByTimeAsync(1000);
  for (const [conversationId, botId] of [["c1", "b1"], ["c2", "b2"], ["gone", "b9"], ["c3", "b3"], ["idle", "b4"]]) {
    dispatchWorkspaceEvent({ type: "bot.working", conversationId: conversationId!, botId: botId!, active: true });
  }
  dispatchWorkspaceEvent({ type: "bot.working", conversationId: "idle", botId: "b4", active: false });
  // The connection drops; the events that would end c1 and c3 are lost with it.
  conns[0]!.end();
  await vi.advanceTimersByTimeAsync(2000);
  expect(conns).toHaveLength(2);
  expect(asked.sort()).toEqual(["/api/conversations/c1/turn", "/api/conversations/c2/turn", "/api/conversations/c3/turn", "/api/conversations/gone/turn"]);
  expect(shown("c1")).toEqual([]);
  expect(shown("c2")).toEqual(["b2"]);
  expect(shown("gone")).toEqual([]);
  // An event newer than the question beats the answer.
  dispatchWorkspaceEvent({ type: "bot.working", conversationId: "c3", botId: "b3", active: false });
  answerC3();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown("c3")).toEqual([]);
  // No gap, no questions.
  await vi.advanceTimersByTimeAsync(15 * MINUTE);
  expect(asked).toHaveLength(4);
});

it("reconnects at once when the browser reports the network back after an offline blip", async () => {
  const conns = serve(() => "live");
  const { refetchAlls } = mount();
  await vi.advanceTimersByTimeAsync(1000);
  conns[0]!.freeze();
  window.dispatchEvent(new Event("offline"));
  await vi.advanceTimersByTimeAsync(5000);
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(100);
  expect(conns).toHaveLength(2);
  expect(live(conns[1]!)).toBe(true);
  expect(refetchAlls()).toBe(1);
  await vi.advanceTimersByTimeAsync(15 * MINUTE);
  expect(conns).toHaveLength(2);
  expect(refetchAlls()).toBe(1);
});

it("fetches each query once per outage, after the stream is back, not on `online` and again on reconnect", async () => {
  let down = false;
  let gate: Promise<void> | undefined;
  let headersAt = 0;
  const conns = serve(
    async () => {
      if (down) return "fail";
      // The transport is back, but the event stream's headers take a while.
      if (gate) await gate;
      headersAt = Date.now();
      return "live";
    },
    async (path) => {
      if (down) throw new TypeError("Failed to fetch");
      sent.push({ path, at: Date.now() });
      return Response.json({ path, at: Date.now() });
    },
  );
  const sent: { path: string; at: number }[] = [];
  const paths = ["/api/bots", "/api/conversations", "/api/routines/r1"];
  const client = createQueryClient();
  const view = renderHook(
    () => {
      useWorkspaceEvents();
      return paths.map((path) => useQuery({ queryKey: [path], queryFn: () => authedFetch(path).then((r) => r.json()) }));
    },
    { wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children) },
  );
  unmount = view.unmount;
  await vi.advanceTimersByTimeAsync(1000);
  expect(sent.map((r) => r.path).sort()).toEqual([...paths].sort());

  for (let outage = 0; outage < 2; outage++) {
    window.dispatchEvent(new Event("offline"));
    down = true;
    conns.at(-1)!.freeze();
    await vi.advanceTimersByTimeAsync(90_000);
    const before = sent.length;
    let openGate!: () => void;
    gate = new Promise((r) => (openGate = r));
    down = false;
    const onlineAt = Date.now();
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(3000);
    // Nothing is fetched while the stream is on its way: it would all be fetched again.
    expect(sent.length).toBe(before);
    openGate();
    gate = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    const after = sent.slice(before);
    expect(after.map((r) => r.path).sort()).toEqual([...paths].sort());
    expect(headersAt).toBeGreaterThanOrEqual(onlineAt + 3000);
    expect(after.every((r) => r.at >= headersAt)).toBe(true);
    // The cache holds what was fetched after the stream was back.
    for (const path of paths) expect(client.getQueryData<{ at: number }>([path])!.at).toBeGreaterThanOrEqual(headersAt);
  }
  // Nothing more while the stream stays up.
  const settled = sent.length;
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(sent.length).toBe(settled);
});

it("refetches at once when the network is back but the event stream isn't", async () => {
  let streamBroken = false;
  const conns = serve(() => (streamBroken ? "unavailable" : "live"));
  const { refetchAlls } = mount();
  await vi.advanceTimersByTimeAsync(1000);
  window.dispatchEvent(new Event("offline"));
  conns[0]!.freeze();
  streamBroken = true;
  await vi.advanceTimersByTimeAsync(5000);
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(100);
  // The stream's first try after `online` failed: the queries are refreshed without it.
  expect(refetchAlls()).toBe(1);
  // Later failures don't repeat that; the stream refetches once more when it is back.
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(refetchAlls()).toBe(1);
  streamBroken = false;
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(eventStreamOpen()).toBe(true);
  expect(refetchAlls()).toBe(2);
});

it("recovers when fetch and its body ignore the abort signal, and frees a response that arrived too late", async () => {
  let release!: () => void;
  const conns = serve(async (n) => {
    if (n === 0) return "deaf";
    if (n === 1) return "deafSilent";
    if (n === 2) {
      // Answered only after the watchdog gave up on it.
      await new Promise<void>((r) => (release = r));
      return "live";
    }
    return "live";
  });
  const { refetchAlls } = mount();
  // 0 s: no answer ever. ~46 s: headers, then nothing. ~93 s: an answer that comes too late. ~140 s: a working stream.
  await vi.advanceTimersByTimeAsync(3 * MINUTE);
  expect(conns).toHaveLength(4);
  expect(conns.cancelled).toContain(1);
  expect(eventStreamOpen()).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(MINUTE);
  // The late answer is closed at once instead of holding a stream slot on the server.
  expect(conns.cancelled).toContain(2);
  expect(conns).toHaveLength(4);
  expect(live(conns[3]!)).toBe(true);
  // The silent stream looked open once, then the working one: each followed a gap.
  expect(refetchAlls()).toBe(2);
});

it("doesn't replace a stream that just recovered when a forced wake-up arrives after it", async () => {
  const conns = serve(() => "live");
  const { refetchAlls } = mount();
  await vi.advanceTimersByTimeAsync(1000);
  conns[0]!.freeze();
  // The watchdog gives up and the stream reconnects before the native resume arrives.
  await vi.advanceTimersByTimeAsync(STALL + 1500);
  expect(conns).toHaveLength(2);
  restartEventStream(true);
  await vi.advanceTimersByTimeAsync(1000);
  restartEventStream(true);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(conns).toHaveLength(2);
  expect(refetchAlls()).toBe(1);
});

it("retries at once when restarted during backoff", async () => {
  let failing = true;
  const conns = serve(() => (failing ? "fail" : "live"));
  mount();
  await vi.advanceTimersByTimeAsync(4000); // attempts at 0, ~1, ~3 s; the next waits ~4 s
  const tries = conns.length;
  failing = false;
  restartEventStream();
  await vi.advanceTimersByTimeAsync(10);
  expect(conns).toHaveLength(tries + 1);
  expect(eventStreamOpen()).toBe(true);
});

it("replaces an attempt a wake-up started just before `online`, and falls back if the stream is still unreachable", async () => {
  let reply: Reply = "live";
  const conns = serve(() => reply);
  const { refetchAlls } = mount();
  await vi.advanceTimersByTimeAsync(1000);
  window.dispatchEvent(new Event("offline"));
  conns[0]!.freeze();
  vi.setSystemTime(Date.now() + 10 * MINUTE);
  // The unlock wakes the app first: its attempt goes out on the dead network and hangs.
  reply = "hang";
  restartEventStream(true);
  await vi.advanceTimersByTimeAsync(200);
  expect(conns).toHaveLength(2);
  // 200 ms later the network is back, but /api/events answers 503.
  reply = "unavailable";
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(100);
  expect(conns).toHaveLength(3);
  expect(live(conns[1]!)).toBe(false);
  expect(refetchAlls()).toBe(1); // the fallback, without waiting for the hung attempt's watchdog
  reply = "live";
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(eventStreamOpen()).toBe(true);
  expect(refetchAlls()).toBe(2);
});

it("replaces a connection that recovered moments before another offline → online blip", async () => {
  const conns = serve(() => "live");
  mount();
  await vi.advanceTimersByTimeAsync(1000);
  conns[0]!.end();
  await vi.advanceTimersByTimeAsync(1500);
  expect(conns).toHaveLength(2);
  window.dispatchEvent(new Event("offline"));
  conns[1]!.freeze();
  await vi.advanceTimersByTimeAsync(1000);
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(100);
  expect(conns).toHaveLength(3);
  expect(live(conns[2]!)).toBe(true);
});

it("treats starting offline like going offline", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
  let reply: Reply = "fail";
  try {
    const conns = serve(() => reply);
    const { refetchAlls } = mount();
    await vi.advanceTimersByTimeAsync(5000);
    reply = "unavailable";
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(100);
    expect(refetchAlls()).toBe(1);
    expect(conns.length).toBeGreaterThan(1);
  } finally {
    Reflect.deleteProperty(navigator, "onLine");
  }
});

it("closes the response when a subscriber throws", async () => {
  const conns = serve(() => "live");
  mount();
  await vi.advanceTimersByTimeAsync(1000);
  const off = subscribeEvents(() => {
    throw new Error("listener bug");
  });
  try {
    conns[0]!.send(`data: ${JSON.stringify({ type: "bot.changed", botId: "b1" })}\n\n`);
    await vi.advanceTimersByTimeAsync(10);
    expect(conns.cancelled).toContain(0);
  } finally {
    off();
  }
});
