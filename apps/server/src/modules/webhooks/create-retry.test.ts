/**
 * Retrying POST /api/webhooks after a lost response. The regression: the
 * server committed an endpoint, its 201 never reached the client, the client
 * sent the request again, and a second live endpoint was made while the first
 * was left behind with a secret nobody had. These tests go through the real
 * router on in-memory stores with a controlled clock.
 */
import { MemoryDocumentStore, keys, type PublicWebhookEndpoint, type WebhookEndpoint } from "@botyard/core";
import { afterEach, expect, it } from "vitest";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { queryAll } from "../../lib/http.ts";
import webhooks from "./index.ts";

type Created = PublicWebhookEndpoint & { secret?: string; secretShown?: boolean };

let now = 1_700_000_000_000;
const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  now = 1_700_000_000_000;
});

const input = {
  name: "Deploys",
  signature: { scheme: "github" },
  target: { type: "bot", botId: "bot", promptTemplate: "Deployed: {{payload.id}}" },
};

/** One server process on `docs`. Several of them on the same store are several processes sharing it. */
async function serverProcess(docs: MemoryDocumentStore) {
  const app = await createTestApp({ modules: [webhooks], now: () => now, docs });
  apps.push(app);
  const as = (userId: string) => ({ [TEST_VIEWER_HEADER]: JSON.stringify({ userId, role: "member" }) });
  function create(body: unknown, opts: { key?: string; userId?: string } = {}) {
    return app.app.request("/api/webhooks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...as(opts.userId ?? "alice"),
        ...(opts.key !== undefined && { "idempotency-key": opts.key }),
      },
      body: JSON.stringify(body),
    });
  }
  const call = (path: string, method: string, userId = "alice") => app.app.request("/api/webhooks" + path, { method, headers: as(userId) });
  return { app, create, call };
}

async function fixture() {
  const docs = new MemoryDocumentStore({ now: () => now });
  const one = await serverProcess(docs);
  const endpoints = async () => (await queryAll<WebhookEndpoint>(docs, keys.workspace, { prefix: keys.hook("") })).map((d) => d.data);
  /** Everything stored in the workspace partition, as text. */
  const everything = async () => JSON.stringify(await queryAll(docs, keys.workspace));
  return { docs, ...one, endpoints, everything, another: () => serverProcess(docs) };
}

it("a retry with the same key after a lost 201 gets the same endpoint, and only one exists", async () => {
  const f = await fixture();
  // The server answered this; the client never received it.
  const lost: Created = await (await f.create(input, { key: "create-1" })).json();
  expect(lost).toMatchObject({ secretShown: true });
  expect(lost.secret).toMatch(/^[0-9a-f]{64}$/);

  const retry = await f.create(input, { key: "create-1" });
  expect(retry.status).toBe(201);
  expect(retry.headers.get("idempotent-replayed")).toBe("true");
  const { secret: _secret, secretShown: _shown, ...fields } = lost;
  expect(await retry.json()).toEqual({ ...fields, secretShown: false });
  expect((await f.endpoints()).map((e) => e.id)).toEqual([lost.id]);
  // The key's record is not an endpoint: the listing shows the one endpoint.
  expect((await (await f.call("", "GET")).json()).items.map((e: PublicWebhookEndpoint) => e.id)).toEqual([lost.id]);
});

it("makes one endpoint from concurrent submissions with the same key, and shows its secret to one of them", async () => {
  const f = await fixture();
  const responses = await Promise.all(Array.from({ length: 5 }, () => f.create(input, { key: "double-click" })));
  expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
  const bodies: Created[] = await Promise.all(responses.map((r) => r.json()));
  expect(new Set(bodies.map((b) => b.id)).size).toBe(1);
  expect(bodies.filter((b) => b.secret !== undefined)).toHaveLength(1);
  expect(responses.filter((r) => r.headers.get("idempotent-replayed") === "true")).toHaveLength(4);
  expect(await f.endpoints()).toHaveLength(1);
});

it("makes one endpoint when the retry reaches another server process, or the same one after a restart", async () => {
  const f = await fixture();
  const lost: Created = await (await f.create(input, { key: "across" })).json();
  // A second process on the same store answers the retry.
  const other = await f.another();
  const retry: Created = await (await other.create(input, { key: "across" })).json();
  expect(retry).toMatchObject({ id: lost.id, secretShown: false });
  // The first process stops and a new one starts on the same store.
  await f.app.close();
  const restarted = await f.another();
  expect(await (await restarted.create(input, { key: "across" })).json()).toMatchObject({ id: lost.id, secretShown: false });

  // Two processes taking the same new key at the same moment still make one endpoint.
  const raced: Created[] = await Promise.all([other.create(input, { key: "race" }), restarted.create(input, { key: "race" })].map(async (r) => (await r).json()));
  expect(raced[0]!.id).toBe(raced[1]!.id);
  expect(raced.filter((b) => b.secretShown).length).toBe(1);
  expect((await f.endpoints()).map((e) => e.id).sort()).toEqual([lost.id, raced[0]!.id].sort());
});

it("makes a second endpoint for a genuinely new create with a new key", async () => {
  const f = await fixture();
  const first = await f.create(input, { key: "form-1" });
  const second = await f.create(input, { key: "form-2" });
  expect(second.headers.get("idempotent-replayed")).toBeNull();
  const a: Created = await first.json();
  const b: Created = await second.json();
  expect(a).toMatchObject({ secretShown: true });
  expect(b).toMatchObject({ secretShown: true });
  expect(b.id).not.toBe(a.id);
  expect(b.secret).not.toBe(a.secret);
  expect(await f.endpoints()).toHaveLength(2);
});

it("shows the one-time secret in the first answer only, keeps no copy for replays, and rotation gives a new one", async () => {
  const f = await fixture();
  const first: Created = await (await f.create(input, { key: "once" })).json();
  const plain = first.secret!;
  const replay = await f.create(input, { key: "once" });
  const text = await replay.text();
  expect(JSON.parse(text)).not.toHaveProperty("secret");
  expect(text).not.toContain(plain);
  // The key's record names the endpoint and the request, nothing about the secret.
  const records = (await queryAll(f.docs, keys.workspace, { prefix: "hookcreate#" })).map((d) => d.data);
  expect(records).toEqual([{ endpointId: first.id, requestSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
  expect(await f.everything()).not.toContain(plain);

  const rotated = await f.call(`/${first.id}/rotate-secret`, "POST");
  expect(rotated.status).toBe(200);
  const { secret: next } = await rotated.json();
  expect(next).toMatch(/^[0-9a-f]{64}$/);
  expect(next).not.toBe(plain);
  const [stored] = await f.endpoints();
  expect(f.app.ctx.secrets.decrypt(stored!.secretEnc!, { aad: secretAad.webhook(first.id) })).toBe(next);
  // A replay after the rotation still shows no secret, old or new.
  const late = await (await f.create(input, { key: "once" })).text();
  expect(JSON.parse(late)).toMatchObject({ id: first.id, secretShown: false });
  expect(late).not.toContain(plain);
  expect(late).not.toContain(next);
});

it("replays a create with a supplied secret only for that same secret", async () => {
  const f = await fixture();
  const supplied = { ...input, secret: "whsec_from_the_sender_1" };
  const first: Created = await (await f.create(supplied, { key: "pasted" })).json();
  expect(first).toMatchObject({ secret: "whsec_from_the_sender_1", secretShown: true });
  const replay = await f.create(supplied, { key: "pasted" });
  expect(replay.status).toBe(201);
  const text = await replay.text();
  expect(JSON.parse(text)).toMatchObject({ id: first.id, secretShown: false });
  expect(text).not.toContain("whsec_from_the_sender_1");
  for (const other of [{ ...input, secret: "whsec_from_the_sender_2" }, input]) {
    const refused = await f.create(other, { key: "pasted" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("idempotency_key_conflict");
  }
  expect(await f.endpoints()).toHaveLength(1);
});

it("without a key, as older clients send, answers as before and each request is an endpoint of its own", async () => {
  const f = await fixture();
  const responses = [await f.create(input), await f.create(input)];
  expect(responses.map((r) => r.status)).toEqual([201, 201]);
  expect(responses.map((r) => r.headers.get("idempotent-replayed"))).toEqual([null, null]);
  const bodies: Created[] = await Promise.all(responses.map((r) => r.json()));
  for (const body of bodies) {
    expect(Object.keys(body).sort()).toEqual(
      ["createdAt", "createdBy", "enabled", "hasSecret", "id", "idempotency", "maxAttempts", "name", "secret", "signature", "target", "updatedAt", "url"],
    );
  }
  expect(bodies[0]!.id).not.toBe(bodies[1]!.id);
  expect(await f.endpoints()).toHaveLength(2);
  expect((await queryAll(f.docs, keys.workspace, { prefix: "hookcreate#" }))).toEqual([]);
});

it("scopes keys to the person: the same key from someone else makes their own endpoint", async () => {
  const f = await fixture();
  const alice: Created = await (await f.create(input, { key: "shared", userId: "alice" })).json();
  const bobResponse = await f.create(input, { key: "shared", userId: "bob" });
  expect(bobResponse.headers.get("idempotent-replayed")).toBeNull();
  const bob: Created = await bobResponse.json();
  expect(bob).toMatchObject({ createdBy: "bob", secretShown: true });
  expect(bob.id).not.toBe(alice.id);
  expect(await (await f.create(input, { key: "shared", userId: "bob" })).json()).toMatchObject({ id: bob.id, secretShown: false });
  expect(await (await f.create(input, { key: "shared", userId: "alice" })).json()).toMatchObject({ id: alice.id, secretShown: false });
  expect(await f.endpoints()).toHaveLength(2);
});

it("accepts the key in the body, bounds it, and refuses it for a different endpoint", async () => {
  const f = await fixture();
  const first: Created = await (await f.create({ ...input, idempotencyKey: "body-key" })).json();
  expect(first).not.toHaveProperty("idempotencyKey");
  // Omitted defaults and the same values spelled out are the same request; the header names the same key.
  const replay = await f.create({ ...input, enabled: true, maxAttempts: 5 }, { key: "body-key" });
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect((await replay.json()).id).toBe(first.id);
  const conflict = await f.create({ ...input, name: "Other" }, { key: "body-key" });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({
    error: { code: "idempotency_key_conflict", message: "This idempotency key was already used to create a different webhook endpoint." },
  });
  for (const [body, key] of [[{ ...input, idempotencyKey: "x" }, "y"], [input, "has space"], [input, "k".repeat(256)]] as const) {
    const refused = await f.create(body, { key });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.code).toBe("invalid_idempotency_key");
  }
  // A body field that breaks the rules fails the body's own validation, as api.ts documents.
  for (const idempotencyKey of ["", "k".repeat(256), "has space"]) {
    const refused = await f.create({ ...input, idempotencyKey });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatchObject({ code: "invalid_request", message: expect.stringMatching(/^idempotencyKey: /) });
  }
  expect((await f.create(input, { key: "k".repeat(255) })).status).toBe(201);
  expect(await f.endpoints()).toHaveLength(2);
});

it("answers a late retry with the endpoint as it is now, even after its routine was deleted", async () => {
  const f = await fixture();
  await f.docs.put(keys.workspace, keys.routine("rtn_1"), { id: "rtn_1", name: "Notes", createdBy: "alice" });
  const routineInput = { ...input, target: { type: "routine", routineId: "rtn_1" } };
  const first: Created = await (await f.create(routineInput, { key: "late" })).json();
  await f.docs.delete(keys.workspace, keys.routine("rtn_1"));
  const retry = await f.create(routineInput, { key: "late" });
  expect(retry.status).toBe(201);
  expect(await retry.json()).toMatchObject({ id: first.id, secretShown: false });
  // A new key is a new create, and that one is checked as usual.
  expect((await f.create(routineInput, { key: "fresh" })).status).toBe(400);
});

it("does not bring back a deleted endpoint, and forgets keys after a day", async () => {
  const f = await fixture();
  const first: Created = await (await f.create(input, { key: "gone" })).json();
  expect((await f.call(`/${first.id}`, "DELETE")).status).toBe(200);
  const retry = await f.create(input, { key: "gone" });
  expect(retry.status).toBe(409);
  expect(await retry.json()).toEqual({ error: { code: "idempotency_key_used", message: "The webhook endpoint this request created has since been deleted." } });
  expect(await f.endpoints()).toEqual([]);
  now += 24 * 3_600_000;
  const fresh: Created = await (await f.create(input, { key: "gone" })).json();
  expect(fresh).toMatchObject({ secretShown: true });
  expect(fresh.id).not.toBe(first.id);
});
