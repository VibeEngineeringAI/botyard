import { type DocumentSnapshot, Firestore, type Query, type Settings, Timestamp } from "@google-cloud/firestore";
import {
  assertKey,
  assertTransact,
  clampLimit,
  ConditionFailedError,
  decodeCursor,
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
      return liveDoc<T>(pk, snapshot, this.now());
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
          const cond = op.condition;
          if (
            (cond === "absent" && previous) || (cond === "exists" && !previous) ||
            (typeof cond === "object" && (!previous || previous !== cond.version))
          ) {
            throw new ConditionFailedError();
          }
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
        return { versions, now, json };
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

  async put<T>(pk: string, sk: string, data: T, options: PutOptions = {}): Promise<Doc<T>> {
    const { versions, now, json } = await this.commit(pk, [{ type: "put", sk, data, ...options }]);
    return {
      pk,
      sk,
      data: JSON.parse(json[0]!),
      version: versions[0]! + 1,
      updatedAt: now,
      ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
    };
  }

  async delete(pk: string, sk: string, options: DeleteOptions = {}) {
    const { versions } = await this.commit(pk, [{ type: "delete", sk, ...options }]);
    return versions[0]! > 0;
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
      for (;;) {
        const count = Math.min(64, limit + 1);
        const page = await (after ? query.startAfter(after) : query).limit(count).get();
        const now = this.now();
        for (const snapshot of page.docs) {
          const doc = liveDoc<T>(pk, snapshot, now);
          if (!doc) continue;
          if (items.length === limit) return { items, cursor: encodeCursor(items.at(-1)!.sk) };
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
