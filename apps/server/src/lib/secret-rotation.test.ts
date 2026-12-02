import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConditionFailedError, keys, MemoryDocumentStore, type DocumentStore, type PutOptions } from "@botyard/core";
import { createKeyringSecrets, type SecretKeyring } from "./secrets.ts";
import { inspectEncryptedSecrets, rotateEncryptedSecrets, secretAad, verifyRetiredKey } from "./secret-rotation.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);

function encryptV1(secretKey: string, plain: string): string {
  const key = Buffer.from(hkdfSync("sha256", secretKey, "", "botyard secrets v1", 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

const oldRing = () => createKeyringSecrets({ keys: [{ id: "legacy", secret: A }] });
const newRing = () => createKeyringSecrets({ keys: [{ id: "k2", secret: B }, { id: "legacy", secret: A }] });
const ws = keys.workspace;

/** One record of every family, mixing v1 and v2-under-the-old-key values, as the modules store them. */
async function seed(docs: DocumentStore) {
  const old = oldRing();
  await docs.put(ws, keys.provider("p1"), { id: "p1", name: "OpenRouter", apiKeyEnc: encryptV1(A, "provider key") });
  await docs.put(ws, keys.provider("p2"), { id: "p2", name: "No key" });
  await docs.put(ws, keys.hook("h1"), { id: "h1", secretEnc: old.encrypt("hook secret") });
  await docs.put(ws, keys.install("mcp-x"), { itemId: "mcp-x", secretsEnc: { TOKEN: old.encrypt("token"), OTHER: encryptV1(A, "other") } });
  await docs.put(ws, keys.vapidConfig, { publicKey: "pub", privateKeyEnc: old.encrypt("pem"), createdAt: 1 });
  await docs.put(ws, keys.user("u1"), { id: "u1", email: "u1@example.com" });
  await docs.put(keys.notifications("u1"), keys.notificationChannel("c1"), { id: "c1", kind: "webhook", urlEnc: old.encrypt("https://hook"), secretEnc: encryptV1(A, "sig") });
  await docs.put(keys.notifications("service"), keys.notificationChannel("c2"), { id: "c2", kind: "web-push", pushSubscriptionEnc: old.encrypt("{\"endpoint\":\"https://push\"}") });
  // An expiring record keeps its expiry.
  await docs.put(keys.notifications("u1"), keys.notificationChannel("c3"), { id: "c3", kind: "slack", urlEnc: old.encrypt("https://slack") }, { expiresAt: 10_000_000_000_000 });
}

async function plaintexts(docs: DocumentStore, secrets: SecretKeyring, aad = false) {
  const open = (value: string, context: string) => secrets.decrypt(value, aad ? { aad: context } : {});
  const p1 = (await docs.get<{ apiKeyEnc: string }>(ws, keys.provider("p1")))!.data;
  const h1 = (await docs.get<{ secretEnc: string }>(ws, keys.hook("h1")))!.data;
  const install = (await docs.get<{ secretsEnc: Record<string, string> }>(ws, keys.install("mcp-x")))!.data;
  const vapid = (await docs.get<{ privateKeyEnc: string }>(ws, keys.vapidConfig))!.data;
  const c1 = (await docs.get<{ urlEnc: string; secretEnc: string }>(keys.notifications("u1"), keys.notificationChannel("c1")))!.data;
  const c2 = (await docs.get<{ pushSubscriptionEnc: string }>(keys.notifications("service"), keys.notificationChannel("c2")))!.data;
  return [
    open(p1.apiKeyEnc, secretAad.provider("p1")),
    open(h1.secretEnc, secretAad.webhook("h1")),
    open(install.secretsEnc.TOKEN!, secretAad.install("mcp-x", "TOKEN")),
    open(install.secretsEnc.OTHER!, secretAad.install("mcp-x", "OTHER")),
    open(vapid.privateKeyEnc, secretAad.vapid()),
    open(c1.urlEnc, secretAad.notificationUrl("u1", "c1")),
    open(c1.secretEnc, secretAad.notificationSecret("u1", "c1")),
    open(c2.pushSubscriptionEnc, secretAad.notificationPush("service", "c2")),
  ];
}

const EXPECTED = ["provider key", "hook secret", "token", "other", "pem", "https://hook", "sig", "{\"endpoint\":\"https://push\"}"];

describe("inspectEncryptedSecrets", () => {
  it("counts every family by key id without returning any value", async () => {
    const docs = new MemoryDocumentStore();
    await seed(docs);
    const inventory = await inspectEncryptedSecrets(docs, newRing(), { verifyDecrypt: true });
    expect(inventory.activeKeyId).toBe("k2");
    expect(inventory.configuredKeyIds).toEqual(["k2", "legacy"]);
    expect(inventory.totalFields).toBe(9);
    expect(inventory.byKeyId).toEqual({ v1: 3, legacy: 6 });
    expect(inventory.needsRotationCount).toBe(9);
    expect(inventory.undecryptableCount).toBe(0);
    expect(inventory.unconfiguredKeyIds).toEqual([]);
    expect(inventory.categories.providers).toEqual({ records: 1, fields: 1, byKeyId: { v1: 1 }, needsRotation: 1, undecryptable: 0 });
    expect(inventory.categories.installs.fields).toBe(2);
    expect(inventory.categories.notifications).toMatchObject({ records: 3, fields: 4 });
    expect(inventory.categories.vapid.fields).toBe(1);
    const text = JSON.stringify(inventory);
    for (const plain of EXPECTED) expect(text).not.toContain(plain);
    expect(text).not.toMatch(/v[12]\.[\w-]{10,}/);
  });

  it("flags values under a key this environment lacks and values no key opens", async () => {
    const docs = new MemoryDocumentStore();
    const gone = createKeyringSecrets({ keys: [{ id: "gone", secret: "g".repeat(64) }] });
    await docs.put(ws, keys.hook("h1"), { id: "h1", secretEnc: gone.encrypt("x") });
    await docs.put(ws, keys.hook("h2"), { id: "h2", secretEnc: encryptV1("z".repeat(64), "x") });
    const inventory = await inspectEncryptedSecrets(docs, newRing(), { verifyDecrypt: true });
    expect(inventory.unconfiguredKeyIds).toEqual(["gone"]);
    expect(inventory.undecryptableCount).toBe(2);
  });
});

describe("rotateEncryptedSecrets", () => {
  it("re-encrypts every family under the active key, keeping every plaintext and the rest of each record", async () => {
    const docs = new MemoryDocumentStore();
    await seed(docs);
    const secrets = newRing();
    const progress: string[] = [];
    const summary = await rotateEncryptedSecrets(docs, secrets, { onProgress: (p) => progress.push(`${p.category}:${p.sk}`) });
    expect(summary).toMatchObject({
      dryRun: false, bindAad: false, activeKeyId: "k2",
      rotatedRecords: 7, rotatedFields: 9, unchangedFields: 0, skippedFields: 0, failedRecords: [],
      byKeyIdBefore: { v1: 3, legacy: 6 }, byKeyIdAfter: { k2: 9 },
    });
    expect(progress).toHaveLength(7);
    expect(await plaintexts(docs, createKeyringSecrets({ keys: [{ id: "k2", secret: B }] }))).toEqual(EXPECTED);
    expect((await docs.get(ws, keys.provider("p2")))!.version).toBe(1);
    expect((await docs.get<{ name: string }>(ws, keys.provider("p1")))!.data.name).toBe("OpenRouter");
    expect((await docs.get(keys.notifications("u1"), keys.notificationChannel("c3")))!.expiresAt).toBe(10_000_000_000_000);

    // A second run has nothing left to do, and the old key can be retired.
    const again = await rotateEncryptedSecrets(docs, secrets);
    expect(again).toMatchObject({ rotatedRecords: 0, rotatedFields: 0, unchangedFields: 9 });
    expect(await verifyRetiredKey(docs, secrets, "legacy")).toMatchObject({ ok: true, remaining: 0, remainingV1: 0 });
  });

  it("changes nothing in a dry run", async () => {
    const docs = new MemoryDocumentStore();
    await seed(docs);
    const before = await inspectEncryptedSecrets(docs, newRing());
    const versions = async () => [(await docs.get(ws, keys.provider("p1")))!.version, (await docs.get(ws, keys.install("mcp-x")))!.version];
    const summary = await rotateEncryptedSecrets(docs, newRing(), { dryRun: true });
    expect(summary).toMatchObject({ dryRun: true, rotatedRecords: 7, rotatedFields: 9, byKeyIdAfter: { k2: 9 } });
    expect(await versions()).toEqual([1, 1]);
    expect(await inspectEncryptedSecrets(docs, newRing())).toEqual(before);
  });

  it("binds values to their records with bindAad, and then only bound reads succeed", async () => {
    const docs = new MemoryDocumentStore();
    await seed(docs);
    const secrets = newRing();
    const summary = await rotateEncryptedSecrets(docs, secrets, { bindAad: true });
    expect(summary).toMatchObject({ bindAad: true, rotatedFields: 9, failedRecords: [] });
    expect(await plaintexts(docs, secrets, true)).toEqual(EXPECTED);
    const hook = (await docs.get<{ secretEnc: string }>(ws, keys.hook("h1")))!.data.secretEnc;
    expect(() => secrets.decrypt(hook)).toThrow();
    expect(() => secrets.decrypt(hook, { aad: secretAad.webhook("h2") })).toThrow();

    // Already bound and under the active key: nothing to do either way.
    expect(await rotateEncryptedSecrets(docs, secrets, { bindAad: true })).toMatchObject({ rotatedFields: 0, unchangedFields: 9 });
    expect(await rotateEncryptedSecrets(docs, secrets)).toMatchObject({ rotatedFields: 0, unchangedFields: 9 });

    // Without bindAad, a later key rotation keeps the binding.
    const next = createKeyringSecrets({ keys: [{ id: "k3", secret: "c".repeat(64) }, { id: "k2", secret: B }] });
    expect(await rotateEncryptedSecrets(docs, next)).toMatchObject({ rotatedFields: 9 });
    expect(await plaintexts(docs, next, true)).toEqual(EXPECTED);
  });

  it("binds values that are already under the active key", async () => {
    const docs = new MemoryDocumentStore();
    const secrets = newRing();
    await docs.put(ws, keys.hook("h1"), { id: "h1", secretEnc: secrets.encrypt("s") });
    expect(await rotateEncryptedSecrets(docs, secrets)).toMatchObject({ rotatedFields: 0, unchangedFields: 1 });
    expect(await rotateEncryptedSecrets(docs, secrets, { bindAad: true })).toMatchObject({ rotatedFields: 1 });
    const stored = (await docs.get<{ secretEnc: string }>(ws, keys.hook("h1")))!.data.secretEnc;
    expect(secrets.decrypt(stored, { aad: secretAad.webhook("h1") })).toBe("s");
  });

  it("leaves values no key opens alone and reports them", async () => {
    const docs = new MemoryDocumentStore();
    const stranger = encryptV1("z".repeat(64), "x");
    await docs.put(ws, keys.hook("h1"), { id: "h1", secretEnc: stranger });
    await docs.put(ws, keys.hook("h2"), { id: "h2", secretEnc: encryptV1(A, "y") });
    const summary = await rotateEncryptedSecrets(docs, newRing());
    expect(summary).toMatchObject({ rotatedFields: 1, skippedFields: 1, byKeyIdAfter: { v1: 1, k2: 1 } });
    expect((await docs.get<{ secretEnc: string }>(ws, keys.hook("h1")))!.data.secretEnc).toBe(stranger);
    expect(await verifyRetiredKey(docs, newRing(), "legacy")).toMatchObject({ ok: false, remainingV1: 1, byCategory: { webhooks: 1 } });
  });

  it("never overwrites a concurrent write: it re-reads and rotates the new value", async () => {
    const inner = new MemoryDocumentStore();
    await inner.put(ws, keys.hook("h1"), { id: "h1", name: "before", secretEnc: oldRing().encrypt("first") });
    let raced = false;
    // A live request changes the record between the rotation's read and its write.
    const docs = Object.create(inner) as DocumentStore;
    docs.put = async <T,>(pk: string, sk: string, data: T, options?: PutOptions) => {
      if (!raced && sk === keys.hook("h1")) {
        raced = true;
        await inner.put(ws, keys.hook("h1"), { id: "h1", name: "after", secretEnc: oldRing().encrypt("second") });
      }
      return inner.put(pk, sk, data, options);
    };
    const secrets = newRing();
    const summary = await rotateEncryptedSecrets(docs, secrets);
    expect(summary).toMatchObject({ rotatedRecords: 1, rotatedFields: 1, failedRecords: [] });
    const stored = (await inner.get<{ name: string; secretEnc: string }>(ws, keys.hook("h1")))!;
    expect(stored.data.name).toBe("after");
    expect(secrets.decrypt(stored.data.secretEnc)).toBe("second");
    expect(secrets.keyIdOf(stored.data.secretEnc)).toBe("k2");
    expect(stored.version).toBe(3);
  });

  it("gives up on a record that keeps changing and says so", async () => {
    const inner = new MemoryDocumentStore();
    await inner.put(ws, keys.hook("h1"), { id: "h1", secretEnc: encryptV1(A, "x") });
    const docs = Object.create(inner) as DocumentStore;
    docs.put = async () => {
      throw new ConditionFailedError();
    };
    const summary = await rotateEncryptedSecrets(docs, newRing(), { maxAttempts: 3 });
    expect(summary.rotatedRecords).toBe(0);
    expect(summary.failedRecords).toEqual([{ category: "webhooks", pk: ws, sk: keys.hook("h1"), reason: expect.stringMatching(/3 attempts/) }]);
  });

  it("skips a record deleted while it was being rotated", async () => {
    const inner = new MemoryDocumentStore();
    await inner.put(ws, keys.hook("h1"), { id: "h1", secretEnc: encryptV1(A, "x") });
    const docs = Object.create(inner) as DocumentStore;
    docs.put = async <T,>(pk: string, sk: string, data: T, options?: PutOptions) => {
      await inner.delete(pk, sk);
      return inner.put(pk, sk, data, options);
    };
    const summary = await rotateEncryptedSecrets(docs, newRing());
    expect(summary).toMatchObject({ rotatedRecords: 0, failedRecords: [] });
    expect(await inner.get(ws, keys.hook("h1"))).toBeNull();
  });

  it("reaches notification channels of extra owners", async () => {
    const docs = new MemoryDocumentStore();
    await docs.put(keys.notifications("guest"), keys.notificationChannel("c1"), { id: "c1", urlEnc: encryptV1(A, "u") });
    expect((await rotateEncryptedSecrets(docs, newRing())).rotatedFields).toBe(0);
    expect((await rotateEncryptedSecrets(docs, newRing(), { extraUserIds: ["guest"] })).rotatedFields).toBe(1);
  });
});

describe("verifyRetiredKey", () => {
  it("fails while values remain under the key and refuses the active key", async () => {
    const docs = new MemoryDocumentStore();
    await seed(docs);
    const secrets = newRing();
    expect(await verifyRetiredKey(docs, secrets, "legacy")).toMatchObject({ ok: false, remaining: 6, remainingV1: 3 });
    await expect(verifyRetiredKey(docs, secrets, "k2")).rejects.toThrow(/active key/);
  });
});
