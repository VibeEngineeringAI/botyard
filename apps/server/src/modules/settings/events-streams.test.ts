/**
 * Open event streams in one process: each session is checked once per interval for all its streams,
 * each event is serialized once per shape for all streams, and every stream gets what its viewer may
 * see, in order, until it falls too far behind or its session ends.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_EVENT_TYPES, Conversation, keys, type ComputerEvent, type Viewer, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import type { AuthService } from "../../context.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { forMemberComputerEvent } from "../coordinator/records.ts";
import { createSettingsModule, type SettingsOptions } from "./index.ts";

const apps: BotyardApp[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
});

const SESSION_CHECK_MS = 1_000;
const viewer = (userId: string, role: Viewer["role"]): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });

/** Sessions as a fake auth service sees them; tokens double as session ids. */
type FakeSession = { viewer: Viewer; active: boolean; failChecks: number };

async function fixture(options: SettingsOptions = {}) {
  const app = await createTestApp({ modules: [createSettingsModule({ sessionCheckMs: SESSION_CHECK_MS, pingMs: 60_000, ...options })] });
  apps.push(app);
  const sessions = new Map<string, FakeSession>();
  const ended = new Set<(sessionId: string) => void>();
  const checks = { calls: new Map<string, number>(), inFlight: new Map<string, number>(), maxInFlight: 0, hold: undefined as Promise<void> | undefined };
  const auth: AuthService = {
    async authenticate(token) {
      const session = sessions.get(token);
      return session?.active ? { viewer: session.viewer, sessionId: token } : null;
    },
    async isSessionActive(sessionId) {
      checks.calls.set(sessionId, (checks.calls.get(sessionId) ?? 0) + 1);
      const inFlight = (checks.inFlight.get(sessionId) ?? 0) + 1;
      checks.inFlight.set(sessionId, inFlight);
      checks.maxInFlight = Math.max(checks.maxInFlight, inFlight);
      try {
        await checks.hold;
        const session = sessions.get(sessionId);
        if (session && session.failChecks > 0) {
          session.failChecks--;
          throw new Error("The store did not answer in time.");
        }
        return Boolean(session?.active);
      } finally {
        checks.inFlight.set(sessionId, checks.inFlight.get(sessionId)! - 1);
      }
    },
    onSessionEnded(listener) {
      ended.add(listener);
      return () => ended.delete(listener);
    },
  };
  app.ctx.services.auth = auth;
  const session = (token: string, who: Viewer) => sessions.set(token, { viewer: who, active: true, failChecks: 0 });
  /** Ends a session in this process (logout here) or elsewhere (only the periodic check notices). */
  const end = (token: string, here: boolean) => {
    sessions.get(token)!.active = false;
    if (here) for (const listener of [...ended]) listener(token);
  };
  return { app, ctx: app.ctx, session, sessions, end, checks };
}

type Stream = Awaited<ReturnType<typeof openStream>>;

/** Opens a stream and reads it in the background; `stall` stops reading until `resume`. */
async function openStream(app: BotyardApp, token: string) {
  const res = await app.app.request("/api/events", { headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const state = { data: [] as unknown[], named: [] as string[], done: false, stalled: undefined as undefined | { resume: () => void; gate: Promise<void> } };
  let buffer = "";
  let ready!: () => void;
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  const pump = (async () => {
    for (;;) {
      if (state.stalled) await state.stalled.gate;
      const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (name) {
          state.named.push(name);
          if (name === "ready") ready();
        } else if (data) state.data.push(JSON.parse(data));
      }
    }
    state.done = true;
    ready();
  })();
  await isReady;
  return Object.assign(state, {
    stall() {
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      state.stalled = { gate, resume };
    },
    resume() {
      const stalled = state.stalled;
      state.stalled = undefined;
      stalled?.resume();
    },
    async close() {
      state.stalled?.resume();
      await reader.cancel().catch(() => undefined);
      await pump;
    },
    pump,
  });
}

/** Lets pending reads, writes and stream teardown run, without moving the clock. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
};

describe("session checks", () => {
  it("checks a session once per interval for all its streams, and ends them all when it ends elsewhere", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const f = await fixture();
    f.session("tok_a", viewer("alice", "member"));
    f.session("tok_b", viewer("bob", "member"));
    const tabs = await Promise.all([1, 2, 3, 4].map(() => openStream(f.app, "tok_a")));
    const other = await openStream(f.app, "tok_b");
    await vi.advanceTimersByTimeAsync(10 * SESSION_CHECK_MS);
    // Before: one check per stream per interval (40 for alice's four tabs).
    expect(f.checks.calls.get("tok_a")).toBe(10);
    expect(f.checks.calls.get("tok_b")).toBe(10);

    f.end("tok_a", false);
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
    for (const tab of tabs) {
      expect(tab.done).toBe(true);
      expect(tab.named.at(-1)).toBe("signed-out");
    }
    expect(other.done).toBe(false);
    // No streams left for alice: no more checks for her.
    await vi.advanceTimersByTimeAsync(5 * SESSION_CHECK_MS);
    expect(f.checks.calls.get("tok_a")).toBe(11);
    await other.close();
  });

  it("keeps one check in flight per session while the store is slow", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const f = await fixture();
    f.session("tok_a", viewer("alice", "member"));
    let release!: () => void;
    f.checks.hold = new Promise<void>((resolve) => (release = resolve));
    const tabs = await Promise.all([1, 2, 3].map(() => openStream(f.app, "tok_a")));
    await vi.advanceTimersByTimeAsync(5 * SESSION_CHECK_MS);
    expect(f.checks.calls.get("tok_a")).toBe(1);
    f.checks.hold = undefined;
    release();
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
    expect(f.checks.calls.get("tok_a")).toBe(2);
    expect(f.checks.maxInFlight).toBe(1);
    for (const tab of tabs) expect(tab.done).toBe(false);
    await Promise.all(tabs.map((tab) => tab.close()));
  });

  it("closes every stream of a session whose check failed, without signing it out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const f = await fixture();
    f.session("tok_a", viewer("alice", "member"));
    const tabs = await Promise.all([1, 2].map(() => openStream(f.app, "tok_a")));
    f.sessions.get("tok_a")!.failChecks = 1;
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
    for (const tab of tabs) {
      expect(tab.done).toBe(true);
      expect(tab.named).not.toContain("signed-out");
    }
    // A reconnect starts checking afresh.
    const again = await openStream(f.app, "tok_a");
    await vi.advanceTimersByTimeAsync(3 * SESSION_CHECK_MS);
    expect(again.done).toBe(false);
    await again.close();
  });
});

describe("serializing events", () => {
  it("serializes an event once per shape, however many streams get it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const f = await fixture();
    f.session("tok_admin", viewer("root", "admin"));
    f.session("tok_member", viewer("alice", "member"));
    const admins = await Promise.all([1, 2, 3].map(() => openStream(f.app, "tok_admin")));
    const members = await Promise.all([1, 2, 3].map(() => openStream(f.app, "tok_member")));
    const stringify = vi.spyOn(JSON, "stringify");
    const computer: ComputerEvent = { id: "evt_1", computerId: "cmp_x", botId: "bot_x", type: "stopping", at: 1, detail: "evicted", hostId: "host_a" };
    f.ctx.events.publish({ type: "computer.event", event: computer });
    f.ctx.events.publish({ type: "bot.changed", botId: "bot_x" });
    await settle();
    const ofType = (type: string) => stringify.mock.calls.filter(([value]) => (value as { type?: string } | undefined)?.type === type).length;
    expect(ofType("computer.event")).toBe(2);
    expect(ofType("bot.changed")).toBe(1);
    for (const stream of admins) expect(stream.data[0]).toEqual({ type: "computer.event", event: computer });
    for (const stream of members) expect(stream.data[0]).toEqual({ type: "computer.event", event: forMemberComputerEvent(computer) });
    for (const stream of [...admins, ...members]) expect(stream.data[1]).toEqual({ type: "bot.changed", botId: "bot_x" });
    stringify.mockRestore();
    await Promise.all([...admins, ...members].map((stream) => stream.close()));
  });
});

// Random streams for random sessions (admins and members, several tabs each) that open, close,
// stall and resume; random events of every visibility rule and shape; sessions that end here or in
// another process; session checks that fail; time that passes. Every stream that keeps reading gets
// exactly what its viewer may see, in publish order and in its viewer's shape; a stream that stops
// reading is closed once it falls maxPendingEvents behind, having got a prefix of the same; a session
// that ends here closes its streams at once, one that ends elsewhere within one check interval; one
// check at a time per session, and at most one per session per interval.
// BOTYARD_EVENTS_STREAMS_SEED / _RUNS / _STEPS replay or widen it.
const STREAMS = "BOTYARD_EVENTS_STREAMS";
const streamParams = simulationParams(STREAMS, { runs: 8, steps: 60 });
const MAX_PENDING = 12;

it("delivers in order and in shape, closes slow streams and ended sessions, under random traffic", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  await forEachSeed(STREAMS, streamParams, async (seed, random) => {
    const f = await fixture({ maxPendingEvents: MAX_PENDING, maxStreamsPerSession: 3 });
    const users = [viewer("u0", "member"), viewer("u1", "member"), viewer("u2", "member"), viewer("root", "admin")];
    const put = (id: string, extra: Partial<Conversation>) =>
      f.ctx.docs.put(keys.workspace, keys.conversation(id), Conversation.parse({ id, kind: "group", title: id, botIds: ["bot_x"], createdAt: 1, updatedAt: 1, ...extra }));
    await put("conv_open", {});
    await put("conv_private", { ownerId: "u0", memberIds: ["u1"] });
    const mayRead = (who: Viewer, conversationId: string) => conversationId === "conv_open" || who.userId === "u0" || who.userId === "u1";
    const allowedFor = (who: Viewer, event: WorkspaceEvent): boolean => {
      if (who.role !== "admin" && ADMIN_EVENT_TYPES.includes(event.type)) return false;
      if (event.type === "library.changed") return event.ownerId === who.userId;
      if (event.type === "approval.changed") return event.userIds.includes(who.userId) && mayRead(who, event.conversationId);
      if (event.type === "message.created") return mayRead(who, event.conversationId);
      return true;
    };
    const shapeFor = (who: Viewer, event: WorkspaceEvent): unknown => {
      if (event.type === "approval.changed") return { ...event, userIds: [who.userId] };
      if (event.type === "computer.event" && who.role !== "admin") return { ...event, event: forMemberComputerEvent(event.event) };
      return event;
    };

    type Tracked = { stream: Stream; token: string; who: Viewer; expected: unknown[]; stalledAt?: number; endedAt?: number; endedHow?: "here" | "elsewhere" | "failed" };
    const tracked: Tracked[] = [];
    const tokens: string[] = [];
    let tokenCount = 0;
    const log: string[] = [];
    let published = 0;

    const verify = () => {
      for (const t of tracked) {
        const where = `seed ${seed}, ${t.token} (${t.who.userId}): ${log.slice(-12).join("; ")}`;
        const got = t.stream.data;
        // Never more, never other, never out of order: a prefix of what the viewer may see.
        expect(got, `prefix; ${where}`).toEqual(t.expected.slice(0, got.length));
        // A stream blocked on a reader that stopped reading ends once the reader reads again.
        if (t.endedHow === "here" && !t.stream.stalled) expect(t.stream.done, `ended here; ${where}`).toBe(true);
        if (!t.stream.done && t.stalledAt === undefined) expect(got.length, `complete; ${where}`).toBe(t.expected.length);
      }
      expect(f.checks.maxInFlight, `one check at a time per session; seed ${seed}`).toBeLessThanOrEqual(1);
    };

    for (let step = 0; step < streamParams.steps; step++) {
      const pick = random();
      if (pick < 0.15 || !tracked.some((t) => !t.stream.done)) {
        // A new session, or another tab of an active one.
        let token = tokens.length && random() < 0.6 ? pickOne(random, tokens) : undefined;
        if (!token || !f.sessions.get(token)!.active) {
          token = `tok_${tokenCount++}`;
          f.session(token, pickOne(random, users));
          tokens.push(token);
        }
        const who = f.sessions.get(token)!.viewer;
        const stream = await openStream(f.app, token);
        tracked.push({ stream, token, who, expected: [] });
        log.push(`open ${token}`);
      } else if (pick < 0.6) {
        const burst = 1 + pickInt(random, 6);
        for (let i = 0; i < burst; i++) {
          const kind = pickInt(random, 6);
          const conversationId = pickOne(random, ["conv_open", "conv_private"]);
          const event: WorkspaceEvent =
            kind === 0 ? { type: "bot.changed", botId: `bot_${published}` }
            : kind === 1 ? { type: "models.changed" }
            : kind === 2 ? { type: "library.changed", ownerId: pickOne(random, users).userId, fileId: `f_${published}` }
            : kind === 3 ? { type: "approval.changed", conversationId, userIds: users.filter(() => random() < 0.5).map((who) => who.userId), pending: true }
            : kind === 4 ? { type: "message.created", conversationId, messageId: `m_${published}` }
            : { type: "computer.event", event: { id: `evt_${published}`, computerId: "cmp_x", botId: "bot_x", type: "stopping", at: published, detail: pickOne(random, ["evicted", "chat:conv_private"]), hostId: "host_a" } };
          published++;
          for (const t of tracked) if (!t.stream.done && allowedFor(t.who, event)) t.expected.push(shapeFor(t.who, event));
          f.ctx.events.publish(event);
        }
        log.push(`publish ${burst}`);
      } else if (pick < 0.68) {
        const open = tracked.filter((t) => !t.stream.done && !t.stream.stalled);
        if (open.length) {
          const t = pickOne(random, open);
          t.stream.stall();
          t.stalledAt = published;
          log.push(`stall ${t.token}`);
        }
      } else if (pick < 0.74) {
        const stalled = tracked.filter((t) => t.stream.stalled && !t.stream.done);
        if (stalled.length) {
          const t = pickOne(random, stalled);
          t.stream.resume();
          await settle();
          // Unless it was dropped for falling behind meanwhile, it catches up on everything it was owed.
          if (!t.stream.done) t.stalledAt = undefined;
          log.push(`resume ${t.token}`);
        }
      } else if (pick < 0.8) {
        const open = tracked.filter((t) => !t.stream.done);
        if (open.length) {
          const t = pickOne(random, open);
          await t.stream.close();
          log.push(`close ${t.token}`);
        }
      } else if (pick < 0.86) {
        const active = tokens.filter((token) => f.sessions.get(token)!.active);
        if (active.length) {
          const token = pickOne(random, active);
          const here = random() < 0.5;
          // A check already set to fail closes the streams first, without a sign-out.
          const how = here ? "here" : f.sessions.get(token)!.failChecks ? "failed" : "elsewhere";
          f.end(token, here);
          for (const t of tracked) if (t.token === token && !t.stream.done && (!t.endedHow || here)) Object.assign(t, { endedAt: Date.now(), endedHow: how });
          log.push(`end ${token} ${here ? "here" : "elsewhere"}`);
        }
      } else if (pick < 0.9) {
        const active = tokens.filter((token) => f.sessions.get(token)!.active);
        if (active.length) {
          const token = pickOne(random, active);
          f.sessions.get(token)!.failChecks = 1;
          for (const t of tracked) if (t.token === token && !t.stream.done && !t.endedHow) Object.assign(t, { endedAt: Date.now(), endedHow: "failed" });
          log.push(`check fails ${token}`);
        }
      }
      await settle();
      verify();
      // Time passes; session checks happen once per interval per session with open streams.
      const before = [...f.checks.calls.values()].reduce((a, b) => a + b, 0);
      const ms = pickInt(random, 2 * SESSION_CHECK_MS);
      const sessionsOpen = new Set(tracked.filter((t) => !t.stream.done).map((t) => t.token)).size;
      await vi.advanceTimersByTimeAsync(ms);
      const calls = [...f.checks.calls.values()].reduce((a, b) => a + b, 0) - before;
      expect(calls, `checks per interval; seed ${seed}: ${log.slice(-6).join("; ")}`).toBeLessThanOrEqual(sessionsOpen * Math.ceil((ms + 1) / SESSION_CHECK_MS));
      log.push(`+${ms}ms`);
      // A stream whose session ended elsewhere or whose check failed is closed within one interval.
      for (const t of tracked) {
        if (t.endedHow === "elsewhere" && !t.stream.stalled && Date.now() - t.endedAt! >= SESSION_CHECK_MS) {
          expect(t.stream.done, `ended elsewhere; seed ${seed}, ${t.token}: ${log.slice(-12).join("; ")}`).toBe(true);
          expect(t.stream.named.at(-1), `signed out; seed ${seed}, ${t.token}`).toBe("signed-out");
        }
        if (t.endedHow === "failed" && !t.stream.stalled && Date.now() - t.endedAt! >= SESSION_CHECK_MS) {
          expect(t.stream.done, `check failed; seed ${seed}, ${t.token}: ${log.slice(-12).join("; ")}`).toBe(true);
        }
      }
      // A stalled stream is dropped once it is more than maxPendingEvents (plus what the response buffers) behind.
      for (const t of tracked) {
        if (t.stream.stalled && t.stalledAt !== undefined && !t.stream.done && published - t.stalledAt > MAX_PENDING + 64) {
          t.stream.resume();
          await settle();
          expect(t.stream.done, `slow stream dropped; seed ${seed}, ${t.token}: ${log.slice(-12).join("; ")}`).toBe(true);
        }
      }
    }
    for (const t of tracked) t.stream.resume();
    await settle();
    verify();
    for (const t of tracked) await t.stream.close();
    await f.app.close();
    apps.splice(apps.indexOf(f.app), 1);
  });
  // A deep run gets time in proportion, so only its invariants can fail it.
}, Math.max(20_000, streamParams.runs * streamParams.steps * 10));
