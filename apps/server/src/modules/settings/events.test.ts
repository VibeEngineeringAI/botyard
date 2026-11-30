import { afterEach, describe, expect, it } from "vitest";
import { Conversation, keys, type Viewer, type WorkspaceEvent } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { ADMIN, startAuth, type AuthHarness, type Client } from "../auth/test-helpers.ts";
import { createAuthModule } from "../auth/index.ts";
import botsModule from "../bots/index.ts";
import { createSettingsModule } from "./index.ts";

const harnesses: AuthHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

/** Opens GET /api/events and collects what arrives. */
async function open(h: AuthHarness, client: Client) {
  const res = await h.app.request("/api/events", { headers: { authorization: `Bearer ${client.bearer}` } });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const received: { event?: string; data: any }[] = [];
  let buffer = "";
  let done = false;
  const pump = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        received.push({ ...(event ? { event } : {}), data: data ? JSON.parse(data) : undefined });
      }
    }
    done = true;
  })();
  const until = async (test: () => boolean, ms = 2000) => {
    const deadline = Date.now() + ms;
    while (!test()) {
      if (Date.now() > deadline) throw new Error(`timed out; received ${JSON.stringify(received)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  await until(() => received.some((r) => r.event === "ready"));
  return {
    received,
    events: () => received.filter((r) => !r.event).map((r) => r.data as WorkspaceEvent),
    until,
    get done() {
      return done;
    },
    close: async () => {
      await reader.cancel();
      await pump;
    },
  };
}

async function setup(limits: { maxPendingEvents?: number; maxStreamsPerSession?: number; maxStreams?: number } = {}) {
  const h = await startAuth({
    modules: [createSettingsModule({ sessionCheckMs: 20, pingMs: 1000, ...limits }), createAuthModule({ passwordCost: 2 ** 10 }), botsModule],
  });
  harnesses.push(h);
  const admin = await h.bearer(ADMIN.email, ADMIN.password);
  const memberUser = await h.createUser(admin, { email: "m@example.org", password: "member password 1" });
  const member = await h.bearer("m@example.org", "member password 1");
  const adminId = (await admin.request("GET", "/api/auth/me")).json.id;
  const conversation = async (id: string, extra: Partial<Conversation>) => {
    const now = h.clock.time;
    await h.docs.put(keys.workspace, keys.conversation(id), Conversation.parse({ id, kind: "direct", title: id, botIds: ["bot_x"], createdAt: now, updatedAt: now, ...extra }));
  };
  await conversation("conv_member", { ownerId: memberUser.id });
  await conversation("conv_admin", { ownerId: adminId });
  await conversation("conv_group", { kind: "group", ownerId: adminId, memberIds: [memberUser.id] });
  await conversation("conv_shared", {});
  return { h, admin, member, memberId: memberUser.id };
}

const burst: WorkspaceEvent[] = [
  { type: "routing.decision", decisionId: "dec_1" },
  { type: "models.changed" },
  { type: "message.created", conversationId: "conv_member", messageId: "m1" },
  { type: "message.created", conversationId: "conv_admin", messageId: "m2" },
  { type: "message.updated", conversationId: "conv_group", messageId: "m3" },
  { type: "bot.working", conversationId: "conv_admin", botId: "bot_x", active: true },
  { type: "checkpoint.created", conversationId: "conv_member", checkpointId: "c1" },
  { type: "conversation.changed", conversationId: "conv_shared" },
  { type: "conversation.changed", conversationId: "conv_gone" },
  { type: "bot.changed", botId: "bot_x" },
];

describe("live events", () => {
  it("keeps admin-only events from members and conversation events to participants", async () => {
    const { h, admin, member } = await setup();
    const memberStream = await open(h, member);
    const adminStream = await open(h, admin);
    for (const event of burst) h.ctx.events.publish(event);
    await memberStream.until(() => memberStream.events().some((e) => e.type === "bot.changed"));
    await adminStream.until(() => adminStream.events().some((e) => e.type === "bot.changed"));

    expect(memberStream.events()).toEqual([
      { type: "message.created", conversationId: "conv_member", messageId: "m1" },
      { type: "message.updated", conversationId: "conv_group", messageId: "m3" },
      { type: "checkpoint.created", conversationId: "conv_member", checkpointId: "c1" },
      { type: "conversation.changed", conversationId: "conv_shared" },
      { type: "bot.changed", botId: "bot_x" },
    ]);
    // Admins get the admin events but no extra conversation access.
    expect(adminStream.events()).toEqual([
      { type: "routing.decision", decisionId: "dec_1" },
      { type: "models.changed" },
      { type: "message.created", conversationId: "conv_admin", messageId: "m2" },
      { type: "message.updated", conversationId: "conv_group", messageId: "m3" },
      { type: "bot.working", conversationId: "conv_admin", botId: "bot_x", active: true },
      { type: "conversation.changed", conversationId: "conv_shared" },
      { type: "bot.changed", botId: "bot_x" },
    ]);
    await memberStream.close();
    await adminStream.close();
  });

  it("removes lease and conversation ids from computer event details for members, and words stop reasons plainly", async () => {
    const { h, admin, member } = await setup();
    const memberStream = await open(h, member);
    const adminStream = await open(h, admin);
    const base = { computerId: "cmp_x", botId: "bot_x", at: h.clock.time };
    h.ctx.events.publish({ type: "computer.event", event: { ...base, id: "evt_1", type: "lease-expired", detail: "chat:conv_admin" } });
    h.ctx.events.publish({ type: "computer.event", event: { ...base, id: "evt_2", type: "stopping", detail: "evicted" } });
    await memberStream.until(() => memberStream.events().length === 2);
    await adminStream.until(() => adminStream.events().length === 2);
    expect(memberStream.events()).toEqual([
      { type: "computer.event", event: { ...base, id: "evt_1", type: "lease-expired" } },
      { type: "computer.event", event: { ...base, id: "evt_2", type: "stopping", detail: "Stopped to make room for another computer." } },
    ]);
    expect(JSON.stringify(adminStream.events())).toContain('"detail":"evicted"');
    expect(JSON.stringify(adminStream.events())).toContain("chat:conv_admin");
    await memberStream.close();
    await adminStream.close();
  });

  it("notices at once when a member is added to a group", async () => {
    const { h, member, memberId } = await setup();
    const stream = await open(h, member);
    h.ctx.events.publish({ type: "message.created", conversationId: "conv_admin", messageId: "before" });
    const doc = (await h.docs.get<Conversation>(keys.workspace, keys.conversation("conv_admin")))!;
    await h.docs.put(keys.workspace, keys.conversation("conv_admin"), { ...doc.data, memberIds: [memberId] });
    h.ctx.events.publish({ type: "conversation.changed", conversationId: "conv_admin" });
    h.ctx.events.publish({ type: "message.created", conversationId: "conv_admin", messageId: "after" });
    await stream.until(() => stream.events().length === 2);
    expect(stream.events().map((e) => ("messageId" in e ? e.messageId : e.type))).toEqual(["conversation.changed", "after"]);
    await stream.close();
  });

  it("ends the stream when the session ends", async () => {
    const { h, member, admin } = await setup();
    const stream = await open(h, member);
    expect((await member.request("POST", "/api/auth/logout")).status).toBe(200);
    await stream.until(() => stream.done);
    expect(stream.received.at(-1)).toEqual({ event: "signed-out", data: {} });

    // Expiry is noticed by the periodic check (20 ms in this harness).
    const adminStream = await open(h, admin);
    h.clock.time += 8 * 86_400_000;
    await adminStream.until(() => adminStream.done);
    expect(adminStream.received.at(-1)?.event).toBe("signed-out");
  });

  it("ends the stream when the user is disabled by an admin", async () => {
    const { h, member, admin, memberId } = await setup();
    const stream = await open(h, member);
    expect((await admin.request("PATCH", `/api/users/${memberId}`, { disabled: true })).status).toBe(200);
    await stream.until(() => stream.done);
  });

  it("closes a stream whose reader stopped reading, instead of keeping every later event", async () => {
    const { h, member } = await setup({ maxPendingEvents: 10 });
    const res = await h.app.request("/api/events", { headers: { authorization: `Bearer ${member.bearer}` } });
    const reader = res.body!.getReader();
    await reader.read(); // "ready", then the reader stalls
    for (let i = 0; i < 500; i++) h.ctx.events.publish({ type: "bot.changed", botId: `bot_${i}` });
    // What was already written can still be read; then the stream ends.
    let events = 0;
    const deadline = Date.now() + 2000;
    for (;;) {
      const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the stream stayed open")), deadline - Date.now()))]);
      if (chunk.done) break;
      events += new TextDecoder().decode(chunk.value).split("\n\n").filter((block) => block.startsWith("data:")).length;
    }
    expect(events).toBeLessThan(20);
  });

  it("releases its subscriptions and session slot when the session check fails", async () => {
    const { h, member } = await setup({ maxStreamsPerSession: 1 });
    const auth = h.ctx.services.auth!;
    // Count the listeners the events route holds on the event bus and on session ends.
    const busListeners = new Set<unknown>();
    const subscribe = h.ctx.events.subscribe.bind(h.ctx.events);
    h.ctx.events.subscribe = (listener) => {
      busListeners.add(listener);
      const unsubscribe = subscribe(listener);
      return () => {
        busListeners.delete(listener);
        unsubscribe();
      };
    };
    const endListeners = new Set<unknown>();
    const onSessionEnded = auth.onSessionEnded.bind(auth);
    auth.onSessionEnded = (listener) => {
      endListeners.add(listener);
      const stop = onSessionEnded(listener);
      return () => {
        endListeners.delete(listener);
        stop();
      };
    };
    const isSessionActive = auth.isSessionActive.bind(auth);
    const checks: string[] = [];

    for (let round = 0; round < 3; round++) {
      const stream = await open(h, member);
      const otherTab = await open(h, member);
      // The second stream for this session (limit 1) closed the first.
      await stream.until(() => stream.done);
      expect(busListeners.size).toBe(1);
      expect(endListeners.size).toBe(1);
      auth.isSessionActive = async (sessionId) => {
        checks.push(sessionId);
        throw new Error("the store is unavailable");
      };
      await otherTab.until(() => otherTab.done);
      auth.isSessionActive = isSessionActive;
      // A failed check is not a sign-out.
      expect(otherTab.received.some((r) => r.event === "signed-out")).toBe(false);
      expect(busListeners.size).toBe(0);
      expect(endListeners.size).toBe(0);
    }
    expect(checks.length).toBeGreaterThanOrEqual(3);

    // The failed streams left no slot behind: two new streams still close only the older one.
    const fresh = await open(h, member);
    const newer = await open(h, member);
    await fresh.until(() => fresh.done);
    h.ctx.events.publish({ type: "bot.changed", botId: "bot_x" });
    await newer.until(() => newer.events().length === 1);
    expect(newer.done).toBe(false);
    await newer.close();
  });

  it("keeps a few streams per session open and closes the oldest", async () => {
    const { h, member, admin } = await setup({ maxStreamsPerSession: 2 });
    const first = await open(h, member);
    const second = await open(h, member);
    const other = await open(h, admin);
    const third = await open(h, member);
    await first.until(() => first.done);
    h.ctx.events.publish({ type: "bot.changed", botId: "bot_x" });
    for (const stream of [second, third, other]) await stream.until(() => stream.events().length === 1);
    expect(second.done || third.done || other.done).toBe(false);
    for (const stream of [second, third, other]) await stream.close();
  });

  it("ends every open stream as shutdown begins and refuses new ones", async () => {
    const { h, admin, member } = await setup();
    const streams = [await open(h, member), await open(h, admin)];
    let afterSignal: { status: number; done: boolean[] } | undefined;
    h.ctx.onShutdown(async () => {
      const res = await h.app.request("/api/events", { headers: { authorization: `Bearer ${member.bearer}` } });
      afterSignal = { status: res.status, done: streams.map((stream) => stream.done) };
    }, "drain");
    const started = Date.now();
    expect((await h.shutdown()).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(afterSignal).toEqual({ status: 503, done: [true, true] });
  });

  it("caps open streams across the process, but lets a session replace its own oldest", async () => {
    const { h, admin, member } = await setup({ maxStreams: 2, maxStreamsPerSession: 1 });
    const first = await open(h, member);
    const other = await open(h, admin);
    // A new session finds the process full.
    const another = await h.bearer("m@example.org", "member password 1");
    const refused = await h.app.request("/api/events", { headers: { authorization: `Bearer ${another.bearer}` } });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("5");
    expect((await refused.json()).error.code).toBe("too_many_streams");
    // The member's own session swaps its stream rather than adding one.
    const second = await open(h, member);
    await first.until(() => first.done);
    h.ctx.events.publish({ type: "bot.changed", botId: "bot_x" });
    for (const stream of [second, other]) await stream.until(() => stream.events().length === 1);
    // Once one closes, a new session gets in.
    await other.close();
    const third = await open(h, another);
    await third.close();
    await second.close();
  });
});

describe("live event stream limits", () => {
  const service: Viewer = { userId: "svc", role: "admin", name: "svc", email: "svc@example.test", via: "service" };

  it("reads the process-wide cap from BOTYARD_MAX_SSE_STREAMS", async () => {
    const app = await createTestApp({ modules: [createSettingsModule({ sessionCheckMs: 20 })], config: { env: { BOTYARD_MAX_SSE_STREAMS: "1" } } });
    try {
      const headers = { [TEST_VIEWER_HEADER]: JSON.stringify(service) };
      const first = await app.app.request("/api/events", { headers });
      expect(first.status).toBe(200);
      const reader = first.body!.getReader();
      await reader.read();
      expect((await app.app.request("/api/events", { headers })).status).toBe(429);
      await reader.cancel();
    } finally {
      await app.close();
    }
  });

  it("refuses to start with a cap that is not a positive whole number", async () => {
    for (const value of ["0", "-3", "many", "1.5"]) {
      await expect(createTestApp({ modules: [createSettingsModule()], config: { env: { BOTYARD_MAX_SSE_STREAMS: value } } }))
        .rejects.toThrow(`BOTYARD_MAX_SSE_STREAMS must be a positive whole number, not "${value}".`);
    }
  });
});
