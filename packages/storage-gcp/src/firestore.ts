import { type DocumentSnapshot, FieldValue, Firestore, type Query, type Settings, Timestamp } from "@google-cloud/firestore";
import {
  assertKey,
  assertTransact,
  clampLimit,
  ConditionFailedError,
  decodeCursor,
  type Condition,
  type DeleteOptions,
  type Doc,
  type DocumentStore,
  encodeCursor,
  encodeData,
  type PutOptions,
  type QueryOptions,
  type QueryResult,
  StorageError,
  type TransactOp,
} from "@botyard/core";
import { status, storageFailure } from "./errors.ts";

// Two hex digits per byte preserve lexicographic order, including proper prefixes.
export function keyId(key: string): string {
  return Buffer.from(key).toString("hex");
}

function liveDoc<T>(pk: string, snapshot: DocumentSnapshot, now: number): Doc<T> | null {
  const row = snapshot.data();
  if (!row || (row.expiresAt !== undefined && row.expiresAt <= now)) return null;
  return {
    pk,
    sk: row.sk,
    version: row.version,
    updatedAt: row.updatedAt,
    data: JSON.parse(row.json),
    ...(row.expiresAt === undefined ? {} : { expiresAt: row.expiresAt }),
  };
}

// Fetch the live rows still needed (plus the lookahead). When the last fetch skipped
// expired rows, more probably follow: fetch twice that many, up to 512, so a run of
// n expired rows costs about log2(512) + n / 512 fetches instead of n. The growth is
// capped because the SDK buffers a whole fetch in memory and bills every document.
function fetchSize(needed: number, expiredInLastFetch: number) {
  return Math.max(needed, Math.min(512, 2 * expiredInLastFetch));
}

type Observation = { version: number; expiresAt?: number; time: Timestamp };

function matches(version: number, condition?: Condition) {
  if (condition === undefined) return true;
  if (condition === "absent") return version === 0;
  if (condition === "exists") return version > 0;
  return version > 0 && condition.version === version;
}

interface Options {
  firestore?: Firestore;
  settings?: Settings;
  projectId?: string;
  databaseId?: string;
  collection?: string;
  now?: () => number;
}

export class FirestoreDocumentStore implements DocumentStore {
  private readonly db: Firestore;
  private readonly ownsClient: boolean;
  private readonly collection: string;
  private readonly now: () => number;
  private readonly observed = new Map<string, Observation>();

  constructor(options: Options = {}) {
    this.collection = options.collection ?? "botyard";
    if (
      !this.collection || this.collection.includes("/") || /^(__.*__|\.{1,2})$/.test(this.collection) ||
      Buffer.byteLength(this.collection) > 1500
    ) {
      throw new StorageError("invalid_collection", "Choose a valid root collection name.");
    }
    this.db = options.firestore ?? new Firestore({
      ...options.settings,
      ...(options.projectId && { projectId: options.projectId }),
      ...(options.databaseId && { databaseId: options.databaseId }),
    });
    this.ownsClient = !options.firestore;
    this.now = options.now ?? Date.now;
  }

  private rows(pk: string) {
    assertKey(pk, "pk");
    return this.db.collection(this.collection).doc(keyId(pk)).collection("botyardRows");
  }

  async get<T>(pk: string, sk: string): Promise<Doc<T> | null> {
    assertKey(sk, "sk");
    try {
      const snapshot = await this.rows(pk).doc(keyId(sk)).get();
      const result = liveDoc<T>(pk, snapshot, this.now());
      if (result && snapshot.updateTime) this.remember(snapshot.ref.path, result.version, snapshot.updateTime, result.expiresAt);
      return result;
    } catch (error) {
      storageFailure("Firestore read", error);
    }
  }

  private async commit(pk: string, ops: TransactOp[]) {
    const rows = this.rows(pk);
    assertTransact(ops);
    try {
      const json = ops.map((op) => op.type === "put" ? encodeData(op.data) : "");
      const refs = ops.map((op) => rows.doc(keyId(op.sk)));
      return await this.db.runTransaction(async (tx) => {
        // All reads precede writes. Re-evaluate expiry on each SDK retry.
        const snapshots = await tx.getAll(refs[0]!, ...refs.slice(1), { fieldMask: ["version", "expiresAt"] });
        const now = this.now();
        const versions = snapshots.map((snap) => {
          const row = snap.data();
          if (!row || (row.expiresAt !== undefined && row.expiresAt <= now)) return 0;
          return Number(row.version);
        });
        for (const [i, op] of ops.entries()) {
          const previous = versions[i]!;
          if (!matches(previous, op.condition)) throw new ConditionFailedError();
          if (op.type === "delete") tx.delete(refs[i]!);
          if (op.type === "put") {
            tx.set(refs[i]!, {
              sk: op.sk,
              version: previous + 1,
              updatedAt: now,
              json: json[i],
              ...(op.expiresAt === undefined
                ? {}
                : { expiresAt: op.expiresAt, ttl: Timestamp.fromMillis(op.expiresAt) }),
            });
          }
        }
        return { versions, now };
      }, { maxAttempts: 5 });
    } catch (error) {
      // Conditions fail inside the callback with ConditionFailedError. ABORTED here means the
      // SDK's retries ran out under contention, which says nothing about the caller's condition.
      if (status(error) === 10) {
        throw new StorageError("conflict", "The Firestore transaction kept conflicting with other writes.", { cause: error });
      }
      storageFailure("Firestore transaction", error);
    }
  }

  private remember(path: string, version: number, time: Timestamp, expiresAt?: number) {
    this.observed.delete(path);
    if (this.observed.size >= 256) this.observed.delete(this.observed.keys().next().value!);
    this.observed.set(path, { version, expiresAt, time });
  }

  private async mutate(pk: string, sk: string, json: string | undefined, options: PutOptions) {
    assertKey(sk, "sk");
    const ref = this.rows(pk).doc(keyId(sk));
    let seen = this.observed.get(ref.path);
    let readFirst = !seen && options.condition !== "absent";
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (readFirst) {
          const [snap] = await this.db.getAll(ref, { fieldMask: ["version", "expiresAt"] });
          const row = snap!.data();
          seen = row && { version: row.version, expiresAt: row.expiresAt, time: snap!.updateTime! };
        }
        const now = this.now();
        const previous = seen && (seen.expiresAt === undefined || seen.expiresAt > now) ? seen.version : 0;
        const allowed = matches(previous, options.condition);
        if (!allowed || (json === undefined && !previous)) {
          // A stale observation can only authorize a conditional write, never a rejection.
          if (!readFirst) {
            readFirst = true;
            continue;
          }
          if (!allowed) throw new ConditionFailedError();
          return { version: 0, now };
        }
        try {
          if (json === undefined) {
            await ref.delete({ lastUpdateTime: seen!.time });
            this.observed.delete(ref.path);
            return { version: previous, now };
          }
          const { expiresAt } = options;
          const version = previous + 1;
          const row = { sk, json, updatedAt: now, version,
            ...(expiresAt !== undefined && { expiresAt, ttl: Timestamp.fromMillis(expiresAt) }) };
          const result = seen
            ? await ref.update({ ...row, ...(expiresAt === undefined && { expiresAt: FieldValue.delete(), ttl: FieldValue.delete() }) },
              { lastUpdateTime: seen.time })
            : await ref.create(row);
          this.remember(ref.path, version, result.writeTime, expiresAt);
          return { version, now };
        } catch (error) {
          if (![5, 6, 9].includes(status(error))) throw error;
          this.observed.delete(ref.path);
          readFirst = true;
        }
      }
      // Let the SDK serialize heavily contended writes after optimistic retries.
      const result = await this.commit(pk, [json === undefined
        ? { type: "delete", sk, condition: options.condition as DeleteOptions["condition"] }
        : { type: "put", sk, data: JSON.parse(json), ...options }]);
      const previous = result.versions[0]!;
      return { version: json === undefined ? previous : previous + 1, now: result.now };
    } catch (error) {
      storageFailure("Firestore write", error);
    }
  }

  async put<T>(pk: string, sk: string, data: T, options: PutOptions = {}): Promise<Doc<T>> {
    const json = encodeData(data);
    const { version, now } = await this.mutate(pk, sk, json, options);
    return { pk, sk, data: JSON.parse(json), version, updatedAt: now,
      ...(options.expiresAt !== undefined && { expiresAt: options.expiresAt }) };
  }

  async delete(pk: string, sk: string, options: DeleteOptions = {}) {
    return (await this.mutate(pk, sk, undefined, options)).version !== 0;
  }

  async transact(pk: string, ops: TransactOp[]) {
    await this.commit(pk, ops);
  }

  async query<T>(pk: string, options: QueryOptions = {}): Promise<QueryResult<T>> {
    const limit = clampLimit(options.limit);
    const items: Doc<T>[] = [];
    try {
      let query: Query = this.rows(pk).orderBy("sk", options.reverse ? "desc" : "asc");
      let low = options.from;
      let high = options.to;
      if (options.prefix) {
        if (low === undefined || low < options.prefix) low = options.prefix;
        const end = options.prefix + "\uffff";
        if (high === undefined || high > end) high = end;
      }
      if (low !== undefined && high !== undefined && low >= high) return { items };
      if (low !== undefined) query = query.where("sk", ">=", low);
      if (high !== undefined) query = query.where("sk", "<", high);
      let after = options.cursor && decodeCursor(options.cursor);
      let expired = 0;
      for (;;) {
        const count = fetchSize(limit + 1 - items.length, expired);
        const page = await (after ? query.startAfter(after) : query).limit(count).get();
        const now = this.now();
        expired = 0;
        for (const snapshot of page.docs) {
          const doc = liveDoc<T>(pk, snapshot, now);
          if (!doc) {
            expired++;
            continue;
          }
          if (items.length === limit) return { items, cursor: encodeCursor(items.at(-1)!.sk) };
          if (snapshot.updateTime) this.remember(snapshot.ref.path, doc.version, snapshot.updateTime, doc.expiresAt);
          items.push(doc);
        }
        if (page.size < count) return { items };
        after = page.docs.at(-1)!.get("sk");
      }
    } catch (error) {
      storageFailure("Firestore query", error);
    }
  }

  async ping() {
    // This reserved path is outside the hex-encoded partition space.
    try {
      await this.db.collection(this.collection).doc(`health-${crypto.randomUUID()}`).delete();
    } catch (error) {
      storageFailure("Firestore health check", error);
    }
  }

  async close() {
    if (this.ownsClient) await this.db.terminate();
  }
}
