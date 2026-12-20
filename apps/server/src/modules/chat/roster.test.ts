/**
 * Adding people to a group chat through the real PATCH handler, as the web
 * client's "Add people by email" does it. `memberIds`/`memberEmails` replace
 * the member list (PROTOCOL.md), so adding means sending the current list too.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { keys, type Viewer } from "@botyard/core";
import { startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function indexEmail(harness: Harness, viewer: Viewer) {
  const email = viewer.email.toLowerCase();
  await harness.ctx.docs.put(keys.workspace, keys.userByEmail(createHash("sha256").update(email).digest("hex")), { userId: viewer.userId });
}

/** Alice (an ordinary member) started a group with Bob (another member); Kit is not in it yet. */
async function aliceAndBobsChat() {
  h = await startHarness();
  const alice = await h.addUser("alice");
  const bob = await h.addUser("bob");
  const kit = await h.addUser("kit");
  for (const person of [alice, bob, kit]) await indexEmail(h, person);
  const atlas = await h.addBot("Atlas");
  const mira = await h.addBot("Mira");
  const chat = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberIds: [bob.userId] }, 201, alice);
  return { harness: h, alice, bob, kit, id: chat.id as string };
}

/** What the web client sends: the roster as the server has it now, plus the new addresses. */
async function addByEmail(harness: Harness, owner: Viewer, id: string, emails: string[]) {
  const current = await harness.call("GET", `conversations/${id}`, undefined, 200, owner);
  return harness.call("PATCH", `conversations/${id}`, { memberIds: current.memberIds, memberEmails: emails }, 200, owner);
}

describe("adding people to a group chat", () => {
  it("lets the invitee in and keeps everyone already there", async () => {
    const { harness, alice, bob, kit, id } = await aliceAndBobsChat();
    const updated = await addByEmail(harness, alice, id, ["KIT@example.test"]);
    expect(updated.memberIds).toEqual(["bob", "kit"]);
    for (const viewer of [alice, bob, kit]) {
      expect((await harness.call("GET", `conversations/${id}`, undefined, 200, viewer)).id).toBe(id);
      await harness.call("GET", `conversations/${id}/messages`, undefined, 200, viewer);
      const listed = await harness.call("GET", "conversations", undefined, 200, viewer);
      expect(listed.items.map((c: { id: string }) => c.id)).toContain(id);
    }
    const people = await harness.call("GET", `conversations/${id}/people`, undefined, 200, bob);
    expect(people.items.map((p: { id: string }) => p.id)).toEqual(["alice", "bob", "kit"]);
  });

  it("still replaces the list for callers that send only the new addresses", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    const replaced = await harness.call("PATCH", `conversations/${id}`, { memberEmails: ["kit@example.test"] }, 200, alice);
    expect(replaced.memberIds).toEqual(["kit"]);
    await harness.call("GET", `conversations/${id}`, undefined, 404, bob);
  });

  it("keeps the others when the owner lists their own address", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    expect((await addByEmail(harness, alice, id, ["alice@example.test"])).memberIds).toEqual(["bob"]);
    await harness.call("GET", `conversations/${id}`, undefined, 200, bob);
    // Sent on its own, the owner's address is an explicit replacement that leaves only the owner.
    expect((await harness.call("PATCH", `conversations/${id}`, { memberEmails: ["alice@example.test"] }, 200, alice)).memberIds).toEqual([]);
  });

  it("does not bring back someone who left or drop someone added since, when the list is read at save time", async () => {
    const { harness, alice, bob, kit, id } = await aliceAndBobsChat();
    const carol = await harness.addUser("carol");
    await indexEmail(harness, carol);
    await addByEmail(harness, alice, id, ["kit@example.test"]);
    await harness.call("POST", `conversations/${id}/leave`, undefined, 200, bob);
    const updated = await addByEmail(harness, alice, id, ["carol@example.test"]);
    expect(updated.memberIds).toEqual(["kit", "carol"]);
    await harness.call("GET", `conversations/${id}`, undefined, 404, bob);
    await harness.call("GET", `conversations/${id}`, undefined, 200, kit);
    // Retrying the same addition changes nothing.
    expect((await addByEmail(harness, alice, id, ["carol@example.test"])).memberIds).toEqual(["kit", "carol"]);
  });

  it("keeps a member whose account was deleted when someone is added", async () => {
    const { harness, alice, id } = await aliceAndBobsChat();
    await harness.ctx.docs.delete(keys.workspace, keys.user("bob"));
    expect((await addByEmail(harness, alice, id, ["kit@example.test"])).memberIds).toEqual(["bob", "kit"]);
    // A deleted account still cannot be added to a chat it is not in.
    const other = await harness.call("POST", "conversations", { kind: "group", botIds: (await harness.call("GET", `conversations/${id}`, undefined, 200, alice)).botIds }, 201, alice);
    await harness.call("PATCH", `conversations/${other.id}`, { memberIds: ["bob"] }, 400, alice);
  });

  it("leaves the list as it was when an address is unknown", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    const current = await harness.call("GET", `conversations/${id}`, undefined, 200, alice);
    await harness.call("PATCH", `conversations/${id}`, { memberIds: current.memberIds, memberEmails: ["kit@example.test", "nobody@example.test"] }, 400, alice);
    expect((await harness.call("GET", `conversations/${id}`, undefined, 200, alice)).memberIds).toEqual(["bob"]);
    await harness.call("GET", `conversations/${id}`, undefined, 200, bob);
  });
});
