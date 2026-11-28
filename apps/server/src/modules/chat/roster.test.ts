/**
 * Who is in a group chat, changed through the real PATCH and leave handlers.
 * `addMemberIds`/`addMemberEmails` add to the member list as it is when the
 * change is saved; `memberIds`/`memberEmails` replace it (PROTOCOL.md).
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConditionFailedError, keys, type TransactOp, type Viewer } from "@botyard/core";
import { startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
let second: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await second?.close();
  await h?.close();
  h = second = undefined;
});

async function indexEmail(harness: Harness, viewer: Viewer) {
  const email = viewer.email.toLowerCase();
  await harness.ctx.docs.put(keys.workspace, keys.userByEmail(createHash("sha256").update(email).digest("hex")), { userId: viewer.userId });
}

async function addPerson(harness: Harness, id: string) {
  const viewer = await harness.addUser(id);
  await indexEmail(harness, viewer);
  return viewer;
}

/** Alice (an ordinary member) started a group with Bob (another member); Kit is not in it yet. */
async function aliceAndBobsChat() {
  h = await startHarness();
  const alice = await addPerson(h, "alice");
  const bob = await addPerson(h, "bob");
  const kit = await addPerson(h, "kit");
  const atlas = await h.addBot("Atlas");
  const mira = await h.addBot("Mira");
  const chat = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, mira.id], memberIds: [bob.userId] }, 201, alice);
  return { harness: h, alice, bob, kit, id: chat.id as string };
}

/** What the web client's "Add people by email" sends. */
function addByEmail(harness: Harness, owner: Viewer, id: string, emails: string[], status = 200) {
  return harness.call("PATCH", `conversations/${id}`, { addMemberEmails: emails }, status, owner);
}

const members = async (harness: Harness, owner: Viewer, id: string): Promise<string[]> =>
  (await harness.call("GET", `conversations/${id}`, undefined, 200, owner)).memberIds;

/**
 * Runs `meanwhile` once, after the PATCH has read the conversation and just before it writes it,
 * so the write meets a roster changed underneath it, as with a second request or server process.
 */
function beforeNextWrite(harness: Harness, id: string, meanwhile: () => Promise<unknown>) {
  const docs = harness.ctx.docs;
  const transact = docs.transact.bind(docs);
  const state = { ran: false };
  const writesConversation = (ops: TransactOp[]) => ops.some((op) => op.type === "put" && op.sk === keys.conversation(id));
  vi.spyOn(docs, "transact").mockImplementation(async (pk, ops) => {
    if (!state.ran && pk === keys.workspace && writesConversation(ops)) {
      state.ran = true;
      await meanwhile();
    }
    return transact(pk, ops);
  });
  return state;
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

  it("adds by user id too, and changes nothing for people already there or the owner", async () => {
    const { harness, alice, id } = await aliceAndBobsChat();
    expect((await harness.call("PATCH", `conversations/${id}`, { addMemberIds: ["kit", "bob", "alice"] }, 200, alice)).memberIds).toEqual(["bob", "kit"]);
    // Retrying the same addition changes nothing.
    expect((await harness.call("PATCH", `conversations/${id}`, { addMemberIds: ["kit"] }, 200, alice)).memberIds).toEqual(["bob", "kit"]);
    expect((await addByEmail(harness, alice, id, ["alice@example.test"])).memberIds).toEqual(["bob", "kit"]);
  });

  it("still replaces the list for callers that send memberIds or memberEmails", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    const replaced = await harness.call("PATCH", `conversations/${id}`, { memberEmails: ["kit@example.test"] }, 200, alice);
    expect(replaced.memberIds).toEqual(["kit"]);
    await harness.call("GET", `conversations/${id}`, undefined, 404, bob);
    // Sent on its own, the owner's address is an explicit replacement that leaves only the owner.
    expect((await harness.call("PATCH", `conversations/${id}`, { memberEmails: ["alice@example.test"] }, 200, alice)).memberIds).toEqual([]);
  });

  it("refuses a request that both adds and replaces", async () => {
    const { harness, alice, id } = await aliceAndBobsChat();
    const refused = await harness.call("PATCH", `conversations/${id}`, { memberIds: ["bob"], addMemberEmails: ["kit@example.test"] }, 400, alice);
    expect(refused.error.message).toBe("Either add people or replace the member list, not both in one request.");
    expect(await members(harness, alice, id)).toEqual(["bob"]);
  });

  it("is only for the owner of a group chat", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    await addByEmail(harness, bob, id, ["kit@example.test"], 403);
    const direct = await harness.call("POST", "conversations", { kind: "direct", botIds: ["bot_atlas"] }, 201, alice);
    await harness.call("PATCH", `conversations/${direct.id}`, { addMemberIds: ["kit"] }, 400, alice);
    expect(await members(harness, alice, id)).toEqual(["bob"]);
  });

  it("keeps a member whose account was deleted", async () => {
    const { harness, alice, id } = await aliceAndBobsChat();
    await harness.ctx.docs.delete(keys.workspace, keys.user("bob"));
    expect((await addByEmail(harness, alice, id, ["kit@example.test"])).memberIds).toEqual(["bob", "kit"]);
    // A replacement that sends them back keeps them too.
    expect((await harness.call("PATCH", `conversations/${id}`, { memberIds: ["bob", "kit"] }, 200, alice)).memberIds).toEqual(["bob", "kit"]);
    // A deleted account still cannot be added to a chat it is not in.
    const other = await harness.call("POST", "conversations", { kind: "group", botIds: ["bot_atlas", "bot_mira"] }, 201, alice);
    await harness.call("PATCH", `conversations/${other.id}`, { addMemberIds: ["bob"] }, 400, alice);
    await harness.call("PATCH", `conversations/${other.id}`, { memberIds: ["bob"] }, 400, alice);
  });

  it("leaves the list as it was when an address is unknown", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    await addByEmail(harness, alice, id, ["kit@example.test", "nobody@example.test"], 400);
    expect(await members(harness, alice, id)).toEqual(["bob"]);
    await harness.call("GET", `conversations/${id}`, undefined, 200, bob);
  });

  it("refuses an addition that would take the group past 50 other people", async () => {
    const { harness, alice, id } = await aliceAndBobsChat();
    const many = Array.from({ length: 49 }, (_, i) => `p${i}`);
    for (const person of many) await harness.addUser(person);
    await harness.call("PATCH", `conversations/${id}`, { addMemberIds: many }, 200, alice);
    const refused = await addByEmail(harness, alice, id, ["kit@example.test"], 400);
    expect(refused.error.message).toBe("A group chat can include at most 50 other people.");
    expect(await members(harness, alice, id)).toHaveLength(50);
  });
});

describe("adding people while the group changes", () => {
  it("does not bring back someone who left after the owner's form read the list", async () => {
    // The verification case: the owner's page shows Bob; Bob leaves; the owner then invites Kit.
    const { harness, alice, bob, kit, id } = await aliceAndBobsChat();
    expect(await members(harness, alice, id)).toEqual(["bob"]);
    await harness.call("POST", `conversations/${id}/leave`, undefined, 200, bob);
    expect((await addByEmail(harness, alice, id, ["kit@example.test"])).memberIds).toEqual(["kit"]);
    await harness.call("GET", `conversations/${id}`, undefined, 404, bob);
    await harness.call("GET", `conversations/${id}`, undefined, 200, kit);
  });

  it("does not undo a leave saved while the invitation is being saved", async () => {
    const { harness, alice, bob, kit, id } = await aliceAndBobsChat();
    const raced = beforeNextWrite(harness, id, () => harness.call("POST", `conversations/${id}/leave`, undefined, 200, bob));
    const updated = await addByEmail(harness, alice, id, ["kit@example.test"]);
    expect(raced.ran).toBe(true);
    expect(updated.memberIds).toEqual(["kit"]);
    expect(await members(harness, alice, id)).toEqual(["kit"]);
    await harness.call("GET", `conversations/${id}`, undefined, 404, bob);
    await harness.call("GET", `conversations/${id}`, undefined, 200, kit);
    const listed = await harness.call("GET", "conversations", undefined, 200, bob);
    expect(listed.items.map((c: { id: string }) => c.id)).not.toContain(id);
  });

  it("does not bring back someone named in the invitation who left while it was being saved", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    beforeNextWrite(harness, id, () => harness.call("POST", `conversations/${id}/leave`, undefined, 200, bob));
    expect((await addByEmail(harness, alice, id, ["bob@example.test", "kit@example.test"])).memberIds).toEqual(["kit"]);
    await harness.call("GET", `conversations/${id}`, undefined, 404, bob);
  });

  it("keeps both invitations when two are saved at the same time", async () => {
    const { harness, alice, bob, kit, id } = await aliceAndBobsChat();
    const carol = await addPerson(harness, "carol");
    const raced = beforeNextWrite(harness, id, () => addByEmail(harness, alice, id, ["carol@example.test"]));
    const updated = await addByEmail(harness, alice, id, ["kit@example.test"]);
    expect(raced.ran).toBe(true);
    expect(updated.memberIds).toEqual(["bob", "carol", "kit"]);
    for (const viewer of [bob, kit, carol]) await harness.call("GET", `conversations/${id}`, undefined, 200, viewer);
  });

  it("lands every invitation sent at once through two server processes", async () => {
    const { harness, alice, bob, id } = await aliceAndBobsChat();
    second = await startHarness({}, {}, harness);
    const invited = ["kit", "carol", "dan", "erin", "fay", "gus"];
    for (const person of invited.slice(1)) await addPerson(harness, person);
    await Promise.all(invited.map((person, i) => addByEmail(i % 2 ? second! : harness, alice, id, [`${person}@example.test`])));
    expect((await members(harness, alice, id)).sort()).toEqual(["bob", ...invited].sort());
    // A leave racing more invitations stays a leave.
    await Promise.all([
      harness.call("POST", `conversations/${id}/leave`, undefined, 200, bob),
      addByEmail(second, alice, id, ["kit@example.test"]),
      addByEmail(harness, alice, id, ["carol@example.test"]),
    ]);
    expect((await members(harness, alice, id)).sort()).toEqual([...invited].sort());
  });
});

describe("saving a group whose record never stops changing", () => {
  it("gives up with a 409 after a few attempts instead of retrying forever", async () => {
    const { harness, alice, id } = await aliceAndBobsChat();
    const docs = harness.ctx.docs;
    const transact = docs.transact.bind(docs);
    let attempts = 0;
    // Every write of this conversation loses its version check, as under endless contention.
    vi.spyOn(docs, "transact").mockImplementation(async (pk, ops) => {
      if (pk === keys.workspace && ops.some((op) => op.type === "put" && op.sk === keys.conversation(id))) {
        attempts++;
        throw new ConditionFailedError();
      }
      return transact(pk, ops);
    });
    const refused = await addByEmail(harness, alice, id, ["kit@example.test"], 409);
    expect(refused.error.message).toBe("The record changed or already exists. Reload and try again.");
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThanOrEqual(10);
    expect(await members(harness, alice, id)).toEqual(["bob"]);
  }, 3_000);
});
