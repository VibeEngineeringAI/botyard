import { afterEach, describe, expect, it } from "vitest";
import { readChunks, startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("bot-to-bot chats started by a person", () => {
  it("belong to that person: others (admins included) cannot list, read or get events for them", async () => {
    h = await startHarness();
    const alice = await h.addUser("alice");
    const bob = await h.addUser("bob");
    const admin = await h.addUser("boss", "admin");
    const atlas = await h.addBot("Atlas");
    await h.addBot("Juno");
    const mine = (await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, alice)).id;
    const theirs = (await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, bob)).id;

    await readChunks(await h.send(mine, "ask Juno whether ALICE-PRIVATE is serious", {}, alice));
    const [dm, ...rest] = (await h.call("GET", "conversations?kind=bot-dm", undefined, 200, alice)).items;
    expect(rest).toHaveLength(0);
    expect(dm).toMatchObject({ kind: "bot-dm", sourceConversationId: mine });
    expect(JSON.stringify(await h.messages(dm.id, alice))).toContain("ALICE-PRIVATE");

    for (const other of [bob, admin]) {
      expect((await h.call("GET", "conversations?kind=bot-dm", undefined, 200, other)).items).toEqual([]);
      await h.call("GET", `conversations/${dm.id}/messages`, undefined, 404, other);
    }

    // Bob's own exchange between the same bots is a separate chat, so Juno never sees Alice's words while answering him.
    await readChunks(await h.send(theirs, "ask Juno about the weather", {}, bob));
    const [bobs] = (await h.call("GET", "conversations?kind=bot-dm", undefined, 200, bob)).items;
    expect(bobs.id).not.toBe(dm.id);
    expect(JSON.stringify(await h.messages(bobs.id, bob))).not.toContain("ALICE-PRIVATE");
  });

  it("from an unattended run with no owner are readable by nobody but the service token", async () => {
    h = await startHarness();
    const alice = await h.addUser("alice");
    const atlas = await h.addBot("Atlas");
    await h.addBot("Juno");
    const mine = (await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, alice)).id;
    await readChunks(await h.send(mine, "ask Juno whether ALICE-PRIVATE is serious", {}, alice));
    await h.ctx.services.runner!.run({ botId: atlas.id, prompt: "ask Juno for status", trigger: { type: "manual" } });
    // The service token sees the run's chat (and not Alice's); Alice sees only her own.
    const dms = (await h.call("GET", "conversations?kind=bot-dm")).items as { id: string; ownerId?: string; sourceConversationId?: string }[];
    expect(dms).toHaveLength(1);
    expect(dms[0]!.ownerId).toBeUndefined();
    expect(JSON.stringify(await h.messages(dms[0]!.id))).not.toContain("ALICE-PRIVATE");
    const hers = (await h.call("GET", "conversations?kind=bot-dm", undefined, 200, alice)).items as { id: string }[];
    expect(hers.map((c) => c.id)).not.toContain(dms[0]!.id);
    expect(hers).toHaveLength(1);
  });
});
