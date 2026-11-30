/**
 * Who may read which conversation (runs, bot-to-bot chats), the people route,
 * adding people by email, member-safe budget messages and attachment URLs.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { keys, type Viewer } from "@botyard/core";
import { eventFilter } from "../settings/index.ts";
import { conversationVisibleTo } from "./store.ts";
import { readChunks, startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const anonymous = async (harness: Harness, path: string) => {
  // The harness acts as the service token when no viewer is sent, so ask the app with credentials that are not valid.
  const res = await harness.app.request(`/api/${path}`, { headers: { authorization: "Bearer not-a-session" } });
  return res.status;
};

async function people(harness: Harness) {
  return {
    alice: await harness.addUser("alice"),
    bob: await harness.addUser("bob"),
    admin: await harness.addUser("boss", "admin"),
  };
}

async function indexEmail(harness: Harness, viewer: Viewer, disabled = false) {
  const email = viewer.email.toLowerCase();
  await harness.ctx.docs.put(keys.workspace, keys.userByEmail(createHash("sha256").update(email).digest("hex")), { userId: viewer.userId });
  if (disabled) {
    const doc = await harness.ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.user(viewer.userId));
    await harness.ctx.docs.put(keys.workspace, keys.user(viewer.userId), { ...doc!.data, disabled: true });
  }
}

describe("run conversations", () => {
  it("belong to the run's owner: other members and admins get 404 and do not see them listed", async () => {
    h = await startHarness();
    const { alice, bob, admin } = await people(h);
    const atlas = await h.addBot("Atlas");
    const run = await h.ctx.services.runner!.run({ botId: atlas.id, prompt: "ALICE-RUN-SECRET status", trigger: { type: "routine" }, ownerId: "alice" });

    const conversation = await h.call("GET", `conversations/${run.conversationId}`, undefined, 200, alice);
    expect(conversation).toMatchObject({ kind: "run", ownerId: "alice" });
    expect(JSON.stringify(await h.messages(run.conversationId, alice))).toContain("ALICE-RUN-SECRET");
    expect((await h.call("GET", "conversations?kind=run", undefined, 200, alice)).items.map((c: { id: string }) => c.id)).toEqual([run.conversationId]);
    for (const other of [bob, admin]) {
      await h.call("GET", `conversations/${run.conversationId}`, undefined, 404, other);
      await h.call("GET", `conversations/${run.conversationId}/messages`, undefined, 404, other);
      expect((await h.call("GET", "conversations?kind=run", undefined, 200, other)).items).toEqual([]);
    }
    expect(await anonymous(h, `conversations/${run.conversationId}/messages`)).toBe(401);

    expect(await conversationVisibleTo(h.ctx, alice, run.conversationId)).toBe(true);
    expect(await conversationVisibleTo(h.ctx, bob, run.conversationId)).toBe(false);
    expect(await conversationVisibleTo(h.ctx, admin, run.conversationId)).toBe(false);
  });

  it("without an owner are readable by nobody but the service token", async () => {
    h = await startHarness();
    const { alice, admin } = await people(h);
    const atlas = await h.addBot("Atlas");
    const run = await h.ctx.services.runner!.run({ botId: atlas.id, prompt: "ORPHAN-RUN", trigger: { type: "manual" } });
    for (const viewer of [alice, admin]) {
      await h.call("GET", `conversations/${run.conversationId}/messages`, undefined, 404, viewer);
      expect((await h.call("GET", "conversations?kind=run", undefined, 200, viewer)).items).toEqual([]);
      expect(await conversationVisibleTo(h.ctx, viewer, run.conversationId)).toBe(false);
    }
    expect(JSON.stringify(await h.messages(run.conversationId))).toContain("ORPHAN-RUN");
  });
});

describe("bot-to-bot chats", () => {
  it("follow the people of their source conversation now, not when they were created", async () => {
    h = await startHarness();
    const { alice, bob, admin } = await people(h);
    const carol = await h.addUser("carol");
    const atlas = await h.addBot("Atlas");
    const mira = await h.addBot("Mira");
    await h.addBot("Juno");
    const group = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberIds: ["bob"] }, 201, alice);
    await readChunks(await h.send(group.id, "ask Juno whether GROUP-SECRET is fine", { mentions: [atlas.id] }, alice));
    await h.idle();

    const [dm, ...rest] = (await h.call("GET", "conversations?kind=bot-dm", undefined, 200, alice)).items;
    expect(rest).toEqual([]);
    expect(dm).toMatchObject({ kind: "bot-dm", sourceConversationId: group.id });
    expect(JSON.stringify(await h.messages(dm.id, bob))).toContain("GROUP-SECRET");
    expect(await conversationVisibleTo(h.ctx, bob, dm.id)).toBe(true);
    for (const other of [carol, admin]) {
      await h.call("GET", `conversations/${dm.id}/messages`, undefined, 404, other);
      expect((await h.call("GET", "conversations?kind=bot-dm", undefined, 200, other)).items).toEqual([]);
    }

    // Bob leaves the group: he loses the bot-to-bot chat at once.
    await h.call("PATCH", `conversations/${group.id}`, { memberIds: [] }, 200, alice);
    await h.call("GET", `conversations/${dm.id}/messages`, undefined, 404, bob);
    expect((await h.call("GET", "conversations?kind=bot-dm", undefined, 200, bob)).items).toEqual([]);
    expect(await conversationVisibleTo(h.ctx, bob, dm.id)).toBe(false);
    expect(await conversationVisibleTo(h.ctx, alice, dm.id)).toBe(true);
  });

  it("started from a run belong to the run's owner, and from an ownerless run to nobody", async () => {
    h = await startHarness();
    const { alice, bob, admin } = await people(h);
    const atlas = await h.addBot("Atlas");
    await h.addBot("Juno");
    await h.ctx.services.runner!.run({ botId: atlas.id, prompt: "ask Juno about OWNED-RUN", trigger: { type: "routine" }, ownerId: "alice" });
    const [owned] = (await h.call("GET", "conversations?kind=bot-dm", undefined, 200, alice)).items;
    expect(JSON.stringify(await h.messages(owned.id, alice))).toContain("OWNED-RUN");
    for (const other of [bob, admin]) await h.call("GET", `conversations/${owned.id}/messages`, undefined, 404, other);

    await h.ctx.services.runner!.run({ botId: atlas.id, prompt: "ask Juno about ORPHAN-RUN", trigger: { type: "manual" } });
    const all = (await h.call("GET", "conversations?kind=bot-dm")).items as { id: string }[];
    const orphan = all.find((c) => c.id !== owned.id)!;
    expect(orphan).toBeDefined();
    for (const viewer of [alice, bob, admin]) await h.call("GET", `conversations/${orphan.id}/messages`, undefined, 404, viewer);
    expect((await h.call("GET", "conversations?kind=bot-dm", undefined, 200, alice)).items).toHaveLength(1);
  });

  it("events: the exported check follows the same rule", async () => {
    h = await startHarness();
    const { alice, bob } = await people(h);
    expect(await conversationVisibleTo(h.ctx, alice, "conv_missing")).toBe(false);
    const atlas = await h.addBot("Atlas");
    const direct = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, alice);
    expect(await conversationVisibleTo(h.ctx, alice, direct.id)).toBe(true);
    expect(await conversationVisibleTo(h.ctx, bob, direct.id)).toBe(false);
  });
});

describe("live events", () => {
  it("of a person's run and its bot-to-bot chat reach that person only, through the event stream's filter", async () => {
    h = await startHarness();
    const { alice, bob, admin } = await people(h);
    const atlas = await h.addBot("Atlas");
    await h.addBot("Juno");
    const run = await h.ctx.services.runner!.run({ botId: atlas.id, prompt: "ask Juno about RUN-EVENTS", trigger: { type: "routine" }, ownerId: "alice" });
    const [dm] = (await h.call("GET", "conversations?kind=bot-dm", undefined, 200, alice)).items;
    for (const conversationId of [run.conversationId, dm.id]) {
      const event = { type: "message.created" as const, conversationId, messageId: "m" };
      expect(await eventFilter(h.ctx, alice)(event)).toBe(true);
      expect(await eventFilter(h.ctx, bob)(event)).toBe(false);
      expect(await eventFilter(h.ctx, admin)(event)).toBe(false);
    }
  });
});

describe("people in a conversation", () => {
  it("lists the owner and members by name to participants only", async () => {
    h = await startHarness();
    const { alice, bob, admin } = await people(h);
    const carol = await h.addUser("carol");
    const atlas = await h.addBot("Atlas");
    const mira = await h.addBot("Mira");
    const group = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberIds: ["bob"] }, 201, alice);
    const expected = { items: [{ id: "alice", name: "alice" }, { id: "bob", name: "bob" }] };
    expect(await h.call("GET", `conversations/${group.id}/people`, undefined, 200, alice)).toEqual(expected);
    expect(await h.call("GET", `conversations/${group.id}/people`, undefined, 200, bob)).toEqual(expected);
    for (const other of [carol, admin]) await h.call("GET", `conversations/${group.id}/people`, undefined, 404, other);
    expect(await anonymous(h, `conversations/${group.id}/people`)).toBe(401);
  });

  it("lets only the person who started a group change its title, bots, turn limit or people", async () => {
    h = await startHarness();
    const { alice, bob } = await people(h);
    const atlas = await h.addBot("Atlas");
    const mira = await h.addBot("Mira");
    const juno = await h.addBot("Juno");
    const group = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberIds: ["bob"] }, 201, alice);
    for (const patch of [{ title: "Bob's now" }, { botIds: [atlas.id, juno.id] }, { maxBotTurns: 12 }, { memberIds: [] }]) {
      const refused = await h.call("PATCH", `conversations/${group.id}`, patch, 403, bob);
      expect(refused.error.code, JSON.stringify(patch)).toBe("not_owner");
    }
    const unchanged = await h.call("GET", `conversations/${group.id}`, undefined, 200, bob);
    expect(unchanged).toMatchObject({ botIds: [atlas.id, mira.id], memberIds: ["bob"] });
    expect((await h.call("PATCH", `conversations/${group.id}`, { title: "Launch" }, 200, alice)).title).toBe("Launch");
  });

  it("adds people by email, rejecting unknown and disabled addresses alike", async () => {
    h = await startHarness();
    const { alice, bob } = await people(h);
    const dora = await h.addUser("dora");
    await indexEmail(h, bob);
    await indexEmail(h, dora, true);
    const atlas = await h.addBot("Atlas");
    const mira = await h.addBot("Mira");
    const created = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberEmails: ["BOB@example.test"] }, 201, alice);
    expect(created.memberIds).toEqual(["bob"]);
    const unknown = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberEmails: ["nobody@example.test"] }, 400, alice);
    const disabled = await h.call("PATCH", `conversations/${created.id}`, { memberEmails: ["dora@example.test"] }, 400, alice);
    expect(unknown.error.message).toBe("No one in this workspace has the address nobody@example.test.");
    expect(disabled.error.message).toBe("No one in this workspace has the address dora@example.test.");
    expect((await h.call("GET", `conversations/${created.id}`, undefined, 200, alice)).memberIds).toEqual(["bob"]);
  });

  it("keeps the members when a group is renamed", async () => {
    h = await startHarness();
    const { alice } = await people(h);
    const atlas = await h.addBot("Atlas");
    const mira = await h.addBot("Mira");
    const group = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberIds: ["bob"] }, 201, alice);
    const renamed = await h.call("PATCH", `conversations/${group.id}`, { title: "Renamed" }, 200, alice);
    expect(renamed).toMatchObject({ title: "Renamed", memberIds: ["bob"], maxBotTurns: group.maxBotTurns });
  });
});

describe("daily budget", () => {
  it("tells members only that the bot cannot answer more today", async () => {
    h = await startHarness();
    const { alice, admin } = await people(h);
    const atlas = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "demo" }, maxDailyUsd: 1.5, fallbacks: [] } as never });
    const day = new Date(h.clock.time).toISOString().slice(0, 10);
    await h.ctx.docs.put(keys.workspace, keys.spendKey(atlas.id, day), { usd: 2 });
    const mine = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, alice);
    const res = await h.send(mine.id, "hello", {}, alice);
    expect(res.status).toBe(429);
    const body = await res.text();
    expect(JSON.parse(body).error.message).toBe("Atlas cannot answer more today.");
    expect(body).not.toMatch(/\$|1\.50|routing/);
    const theirs = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, admin);
    const adminRes = await h.send(theirs.id, "hello", {}, admin);
    expect(adminRes.status).toBe(429);
    expect(await adminRes.text()).toContain("$1.50");
  });
});

describe("attachments", () => {
  it.each([
    ["http://192.168.1.1/x.png", 400],
    ["file:///etc/passwd", 400],
    ["javascript:alert(1)", 400],
    ["//evil.example/x.png", 400],
    // Links are refused too: the server would fetch them for the model (S1).
    ["https://example.com/cat.png", 400],
    ["data:image/png;base64,iVBORw0KGgo=", 200],
  ])("a file part with %s answers %i", async (url, status) => {
    h = await startHarness();
    const { alice } = await people(h);
    const atlas = await h.addBot("Atlas");
    const mine = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, alice);
    const res = await h.send(mine.id, "look", { message: { id: "m", role: "user", parts: [{ type: "text", text: "look" }, { type: "file", mediaType: "image/png", url }] } }, alice);
    expect(res.status, await res.clone().text()).toBe(status);
    if (status === 200) await readChunks(res);
  });
});
