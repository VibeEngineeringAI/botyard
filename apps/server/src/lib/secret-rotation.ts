/**
 * Inventory and re-encryption of every secret stored in the DocumentStore.
 *
 * Where encrypted fields live (see packages/core/src/keys.ts and the modules that write them):
 *
 *   category       partition            sort key            fields
 *   providers      ws#default           provider#<id>       apiKeyEnc
 *   webhooks       ws#default           hook#<id>           secretEnc
 *   installs       ws#default           install#<itemId>    secretsEnc.<secret name>
 *   notifications  notify#<userId>      channel#<id>        urlEnc, secretEnc, pushSubscriptionEnc
 *   vapid          ws#default           notify#vapid        privateKeyEnc
 *
 * Notification partitions are found through the accounts (`ws#default` / `user#<id>`) plus the API-token
 * viewer `service`; channels of an account that was deleted without its partition are not reached.
 *
 * Nothing here returns or logs a plaintext or a ciphertext: results hold counts, key ids and record keys.
 *
 * AAD. `secretAad` names the context each value can be bound to. Until every caller passes it to
 * encrypt/decrypt, rotate with `bindAad: false` (the default): values keep whatever binding they have.
 * Once callers decrypt with `{ aad, allowUnbound: true }`, rotate with `bindAad: true` to bind every value,
 * then drop `allowUnbound`.
 */
import { ConditionFailedError, keys, type Doc, type DocumentStore } from "@botyard/core";
import type { SecretKeyring } from "./secrets.ts";

/** The context string each stored secret is bound to. JSON arrays, so no id can be read as two. */
export const secretAad = {
  provider: (providerId: string) => JSON.stringify(["provider.apiKey", providerId]),
  webhook: (endpointId: string) => JSON.stringify(["webhook.secret", endpointId]),
  install: (itemId: string, secretName: string) => JSON.stringify(["install.secret", itemId, secretName]),
  notificationUrl: (userId: string, channelId: string) => JSON.stringify(["notification.url", userId, channelId]),
  notificationSecret: (userId: string, channelId: string) => JSON.stringify(["notification.secret", userId, channelId]),
  notificationPush: (userId: string, channelId: string) => JSON.stringify(["notification.push", userId, channelId]),
  vapid: () => JSON.stringify(["vapid.privateKey"]),
};

export type SecretCategory = "providers" | "webhooks" | "installs" | "notifications" | "vapid";
export const SECRET_CATEGORIES: readonly SecretCategory[] = ["providers", "webhooks", "installs", "notifications", "vapid"];

/** Viewers that are not accounts but may own notification channels. */
const NON_ACCOUNT_USER_IDS = ["service"];
const PAGE = 1000;

interface FieldRef {
  /** Path inside `data`: one name, or `secretsEnc` and a secret name. */
  path: readonly [string] | readonly [string, string];
  value: string;
  aad: string;
}

interface SecretRecord {
  category: SecretCategory;
  pk: string;
  sk: string;
}

/** The encrypted fields of one stored record, with the AAD each one belongs to. */
function fieldsOf(record: SecretRecord, data: unknown): FieldRef[] {
  if (!data || typeof data !== "object") return [];
  const d = data as Record<string, unknown>;
  const out: FieldRef[] = [];
  const one = (name: string, aad: string) => {
    const value = d[name];
    if (typeof value === "string" && value) out.push({ path: [name], value, aad });
  };
  const id = record.sk.slice(record.sk.indexOf("#") + 1);
  switch (record.category) {
    case "providers":
      one("apiKeyEnc", secretAad.provider(id));
      break;
    case "webhooks":
      one("secretEnc", secretAad.webhook(id));
      break;
    case "installs": {
      const map = d.secretsEnc;
      if (map && typeof map === "object") {
        for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
          if (typeof value === "string" && value) out.push({ path: ["secretsEnc", name], value, aad: secretAad.install(id, name) });
        }
      }
      break;
    }
    case "notifications": {
      const userId = record.pk.slice(keys.notifications("").length);
      one("urlEnc", secretAad.notificationUrl(userId, id));
      one("secretEnc", secretAad.notificationSecret(userId, id));
      one("pushSubscriptionEnc", secretAad.notificationPush(userId, id));
      break;
    }
    case "vapid":
      one("privateKeyEnc", secretAad.vapid());
      break;
  }
  return out;
}

async function* queryAll(docs: DocumentStore, pk: string, prefix: string): AsyncGenerator<Doc> {
  let cursor: string | undefined;
  do {
    const page = await docs.query(pk, { prefix, limit: PAGE, ...(cursor && { cursor }) });
    yield* page.items;
    cursor = page.cursor;
  } while (cursor);
}

export interface ScanOptions {
  /** More notification owners to check besides the accounts and `service`. */
  extraUserIds?: readonly string[];
}

/** Every stored record that may hold an encrypted field. */
async function* secretRecords(docs: DocumentStore, options: ScanOptions = {}): AsyncGenerator<SecretRecord & { doc: Doc }> {
  const ws = keys.workspace;
  for (const [category, prefix] of [["providers", keys.provider("")], ["webhooks", keys.hook("")], ["installs", keys.install("")]] as const) {
    for await (const doc of queryAll(docs, ws, prefix)) yield { category, pk: ws, sk: doc.sk, doc };
  }
  const vapid = await docs.get(ws, keys.vapidConfig);
  if (vapid) yield { category: "vapid", pk: ws, sk: vapid.sk, doc: vapid };

  const userIds = new Set<string>([...NON_ACCOUNT_USER_IDS, ...(options.extraUserIds ?? [])]);
  for await (const doc of queryAll(docs, ws, keys.user(""))) userIds.add(doc.sk.slice(keys.user("").length));
  for (const userId of userIds) {
    const pk = keys.notifications(userId);
    for await (const doc of queryAll(docs, pk, keys.notificationChannel(""))) yield { category: "notifications", pk, sk: doc.sk, doc };
  }
}

/** Bucket for counting: the key id, `v1`, or `unknown` for a value that is not a ciphertext. */
const bucketOf = (secrets: SecretKeyring, value: string) => secrets.keyIdOf(value) ?? "unknown";
const bump = (counts: Record<string, number>, key: string, by = 1) => {
  counts[key] = (counts[key] ?? 0) + by;
};

export interface CategoryInventory {
  records: number;
  fields: number;
  byKeyId: Record<string, number>;
  needsRotation: number;
  /** Only counted with `verifyDecrypt`. */
  undecryptable: number;
}

export interface SecretInventory {
  activeKeyId: string;
  configuredKeyIds: readonly string[];
  totalFields: number;
  /** Field counts per key id, plus `v1` and `unknown`. */
  byKeyId: Record<string, number>;
  needsRotationCount: number;
  /** Values under a key id this server does not have. They cannot be read until that key is configured. */
  unconfiguredKeyIds: string[];
  /** Only counted with `verifyDecrypt`. */
  undecryptableCount: number;
  categories: Record<SecretCategory, CategoryInventory>;
}

export interface InspectOptions extends ScanOptions {
  /** Also decrypt every value (the plaintext is dropped at once) to count those no configured key opens. */
  verifyDecrypt?: boolean;
}

/** Counts stored secrets by key id and category. Reads only. */
export async function inspectEncryptedSecrets(docs: DocumentStore, secrets: SecretKeyring, options: InspectOptions = {}): Promise<SecretInventory> {
  const categories = Object.fromEntries(
    SECRET_CATEGORIES.map((category) => [category, { records: 0, fields: 0, byKeyId: {}, needsRotation: 0, undecryptable: 0 }]),
  ) as Record<SecretCategory, CategoryInventory>;
  const inventory: SecretInventory = {
    activeKeyId: secrets.activeKeyId,
    configuredKeyIds: secrets.configuredKeyIds,
    totalFields: 0,
    byKeyId: {},
    needsRotationCount: 0,
    unconfiguredKeyIds: [],
    undecryptableCount: 0,
    categories,
  };
  for await (const record of secretRecords(docs, options)) {
    const fields = fieldsOf(record, record.doc.data);
    if (!fields.length) continue;
    const category = categories[record.category];
    category.records++;
    for (const field of fields) {
      const bucket = bucketOf(secrets, field.value);
      category.fields++;
      inventory.totalFields++;
      bump(category.byKeyId, bucket);
      bump(inventory.byKeyId, bucket);
      if (secrets.needsRotation(field.value)) {
        category.needsRotation++;
        inventory.needsRotationCount++;
      }
      if (options.verifyDecrypt && readField(secrets, field) === null) {
        category.undecryptable++;
        inventory.undecryptableCount++;
      }
    }
  }
  inventory.unconfiguredKeyIds = Object.keys(inventory.byKeyId).filter(
    (bucket) => bucket !== "v1" && bucket !== "unknown" && !secrets.configuredKeyIds.includes(bucket),
  );
  return inventory;
}

/** The plaintext of a field and whether it is bound to its AAD, or null when no configured key opens it. */
function readField(secrets: SecretKeyring, field: FieldRef): { plain: string; bound: boolean } | null {
  const v1 = secrets.keyIdOf(field.value) === "v1";
  try {
    // v1 values have no additional data; v2 ones are tried bound first, then unbound.
    if (v1) return { plain: secrets.decrypt(field.value), bound: false };
    return { plain: secrets.decrypt(field.value, { aad: field.aad }), bound: true };
  } catch {
    if (v1) return null;
  }
  try {
    return { plain: secrets.decrypt(field.value), bound: false };
  } catch {
    return null;
  }
}

export interface RotateOptions extends ScanOptions {
  /** Count what would change without writing. */
  dryRun?: boolean;
  /** Bind every value to its `secretAad` context. Only once every caller decrypts with that AAD. */
  bindAad?: boolean;
  /** Attempts per record when a concurrent write moves its version. Default 5. */
  maxAttempts?: number;
  onProgress?: (progress: { category: SecretCategory; pk: string; sk: string; rotatedFields: number; dryRun: boolean }) => void;
}

export interface RotationFailure {
  category: SecretCategory;
  pk: string;
  sk: string;
  reason: string;
}

export interface RotationSummary {
  dryRun: boolean;
  bindAad: boolean;
  activeKeyId: string;
  /** Records written (or, in a dry run, that would be). */
  rotatedRecords: number;
  rotatedFields: number;
  /** Fields already under the active key with the wanted binding. */
  unchangedFields: number;
  /** Fields left as they are because no configured key opens them. */
  skippedFields: number;
  failedRecords: RotationFailure[];
  byKeyIdBefore: Record<string, number>;
  /** After the run; for a dry run, what it would be. */
  byKeyIdAfter: Record<string, number>;
}

interface Plan {
  data: Record<string, unknown>;
  rotated: number;
  unchanged: number;
  skipped: number;
  before: Record<string, number>;
  after: Record<string, number>;
}

function setPath(data: Record<string, unknown>, path: FieldRef["path"], value: string) {
  if (path.length === 1) {
    data[path[0]] = value;
    return;
  }
  data[path[0]] = { ...(data[path[0]] as Record<string, unknown>), [path[1]]: value };
}

function plan(secrets: SecretKeyring, record: SecretRecord, data: unknown, bindAad: boolean): Plan {
  const result: Plan = { data: { ...(data as Record<string, unknown>) }, rotated: 0, unchanged: 0, skipped: 0, before: {}, after: {} };
  for (const field of fieldsOf(record, data)) {
    bump(result.before, bucketOf(secrets, field.value));
    const read = readField(secrets, field);
    if (!read) {
      result.skipped++;
      bump(result.after, bucketOf(secrets, field.value));
      continue;
    }
    const bind = bindAad || read.bound;
    if (!secrets.needsRotation(field.value) && bind === read.bound) {
      result.unchanged++;
      bump(result.after, bucketOf(secrets, field.value));
      continue;
    }
    setPath(result.data, field.path, secrets.encrypt(read.plain, bind ? { aad: field.aad } : {}));
    result.rotated++;
    bump(result.after, secrets.activeKeyId);
  }
  return result;
}

const merge = (into: Record<string, number>, from: Record<string, number>) => {
  for (const [key, count] of Object.entries(from)) bump(into, key, count);
};

/**
 * Re-encrypts every stored secret that is v1 or under a key other than the active one (and, with
 * `bindAad`, every one not yet bound to its record). Each record is written with a version condition;
 * when a live write gets there first, the record is read again and planned afresh, so nothing a person
 * changed meanwhile is overwritten.
 */
export async function rotateEncryptedSecrets(docs: DocumentStore, secrets: SecretKeyring, options: RotateOptions = {}): Promise<RotationSummary> {
  const dryRun = options.dryRun ?? false;
  const bindAad = options.bindAad ?? false;
  const maxAttempts = options.maxAttempts ?? 5;
  const summary: RotationSummary = {
    dryRun, bindAad, activeKeyId: secrets.activeKeyId,
    rotatedRecords: 0, rotatedFields: 0, unchangedFields: 0, skippedFields: 0,
    failedRecords: [], byKeyIdBefore: {}, byKeyIdAfter: {},
  };

  for await (const listed of secretRecords(docs, options)) {
    const record: SecretRecord = { category: listed.category, pk: listed.pk, sk: listed.sk };
    let doc: Doc | null = listed.doc;
    let done = false;
    for (let attempt = 0; attempt < maxAttempts && doc; attempt++) {
      const planned = plan(secrets, record, doc.data, bindAad);
      if (!planned.rotated || dryRun) {
        summary.unchangedFields += planned.unchanged;
        summary.skippedFields += planned.skipped;
        merge(summary.byKeyIdBefore, planned.before);
        merge(summary.byKeyIdAfter, planned.after);
        if (planned.rotated) {
          summary.rotatedRecords++;
          summary.rotatedFields += planned.rotated;
          options.onProgress?.({ ...record, rotatedFields: planned.rotated, dryRun });
        }
        done = true;
        break;
      }
      try {
        await docs.put(record.pk, record.sk, planned.data, {
          condition: { version: doc.version },
          ...(doc.expiresAt !== undefined && { expiresAt: doc.expiresAt }),
        });
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) {
          summary.failedRecords.push({ ...record, reason: error instanceof Error ? error.message : "The write failed." });
          done = true;
          break;
        }
        doc = await docs.get(record.pk, record.sk);
        continue;
      }
      summary.rotatedRecords++;
      summary.rotatedFields += planned.rotated;
      summary.unchangedFields += planned.unchanged;
      summary.skippedFields += planned.skipped;
      merge(summary.byKeyIdBefore, planned.before);
      merge(summary.byKeyIdAfter, planned.after);
      options.onProgress?.({ ...record, rotatedFields: planned.rotated, dryRun });
      done = true;
      break;
    }
    // A record deleted while we worked has nothing left to rotate.
    if (!done && doc) summary.failedRecords.push({ ...record, reason: `It kept changing; gave up after ${maxAttempts} attempts. Run the rotation again.` });
  }
  return summary;
}

export interface RetiredKeyCheck {
  ok: boolean;
  keyId: string;
  /** Fields still under the retired key. */
  remaining: number;
  /** Fields still in the v1 format, which any configured key may have written. */
  remainingV1: number;
  /** Per category, fields under the retired key or v1. */
  byCategory: Record<SecretCategory, number>;
}

/** Whether a key can be removed: true only when no stored value is under it or in the v1 format. */
export async function verifyRetiredKey(docs: DocumentStore, secrets: SecretKeyring, keyId: string, options: ScanOptions = {}): Promise<RetiredKeyCheck> {
  if (keyId === secrets.activeKeyId) throw new Error(`"${keyId}" is the active key. Put the new key first in BOTYARD_SECRET_KEYS before retiring it.`);
  const inventory = await inspectEncryptedSecrets(docs, secrets, options);
  const byCategory = Object.fromEntries(
    SECRET_CATEGORIES.map((category) => {
      const counts = inventory.categories[category].byKeyId;
      return [category, (keyId === "v1" ? 0 : counts[keyId] ?? 0) + (counts.v1 ?? 0)];
    }),
  ) as Record<SecretCategory, number>;
  const remaining = keyId === "v1" ? 0 : inventory.byKeyId[keyId] ?? 0;
  const remainingV1 = inventory.byKeyId.v1 ?? 0;
  return { ok: remaining === 0 && remainingV1 === 0, keyId, remaining, remainingV1, byCategory };
}
