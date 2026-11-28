import {
  assertKey,
  assertObjectKey,
  assertTransact,
  clampLimit,
  ConditionFailedError,
  encodeData,
  resolveObjectRange,
  StorageError,
  type Condition,
  type DeleteOptions,
  type Doc,
  type DocumentStore,
  type ObjectBody,
  type ObjectGetOptions,
  type ObjectInfo,
  type ObjectListOptions,
  type ObjectPutOptions,
  type ObjectStore,
  type PutOptions,
  type QueryOptions,
  type QueryResult,
  type TransactOp,
} from "./storage.ts";

type Stored = { json: string; version: number; updatedAt: number; expiresAt?: number };

/** Reference implementation of DocumentStore. Used in tests and as the zero-config backend. */
export class MemoryDocumentStore implements DocumentStore {
  private readonly partitions = new Map<string, Map<string, Stored>>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  private live(pk: string, sk: string): Stored | undefined {
    const stored = this.partitions.get(pk)?.get(sk);
    if (!stored) return undefined;
    if (stored.expiresAt !== undefined && stored.expiresAt <= this.now()) return undefined;
    return stored;
  }

  private check(pk: string, sk: string, condition: Condition | undefined): void {
    if (condition === undefined) return;
    const current = this.live(pk, sk);
    if (condition === "absent") {
      if (current) throw new ConditionFailedError(`${pk} / ${sk} already exists`);
    } else if (condition === "exists") {
      if (!current) throw new ConditionFailedError(`${pk} / ${sk} does not exist`);
    } else if (!current || current.version !== condition.version) {
      throw new ConditionFailedError(`${pk} / ${sk} is not at version ${condition.version}`);
    }
  }

  private write(pk: string, sk: string, json: string, expiresAt: number | undefined): Stored {
    let partition = this.partitions.get(pk);
    if (!partition) this.partitions.set(pk, (partition = new Map()));
    const previous = this.live(pk, sk);
    const stored: Stored = { json, version: (previous?.version ?? 0) + 1, updatedAt: this.now() };
    if (expiresAt !== undefined) stored.expiresAt = expiresAt;
    partition.set(sk, stored);
    return stored;
  }

  private toDoc<T>(pk: string, sk: string, stored: Stored): Doc<T> {
    const doc: Doc<T> = { pk, sk, data: JSON.parse(stored.json) as T, version: stored.version, updatedAt: stored.updatedAt };
    if (stored.expiresAt !== undefined) doc.expiresAt = stored.expiresAt;
    return doc;
  }

  async get<T>(pk: string, sk: string): Promise<Doc<T> | null> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    const stored = this.live(pk, sk);
    return stored ? this.toDoc<T>(pk, sk, stored) : null;
  }

  async put<T>(pk: string, sk: string, data: T, options: PutOptions = {}): Promise<Doc<T>> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    const json = encodeData(data);
    this.check(pk, sk, options.condition);
    return this.toDoc<T>(pk, sk, this.write(pk, sk, json, options.expiresAt));
  }

  async delete(pk: string, sk: string, options: DeleteOptions = {}): Promise<boolean> {
    assertKey(pk, "pk");
    assertKey(sk, "sk");
    this.check(pk, sk, options.condition);
    const existed = this.live(pk, sk) !== undefined;
    this.partitions.get(pk)?.delete(sk);
    return existed;
  }

  async query<T>(pk: string, options: QueryOptions = {}): Promise<QueryResult<T>> {
    assertKey(pk, "pk");
    const limit = clampLimit(options.limit);
    const after = options.cursor ? decodeCursor(options.cursor) : undefined;
    const keys = [...(this.partitions.get(pk)?.keys() ?? [])].sort(compareKeys);
    if (options.reverse) keys.reverse();
    const items: Doc<T>[] = [];
    let more = false;
    for (const sk of keys) {
      if (options.prefix !== undefined && !sk.startsWith(options.prefix)) continue;
      if (options.from !== undefined && compareKeys(sk, options.from) < 0) continue;
      if (options.to !== undefined && compareKeys(sk, options.to) >= 0) continue;
      if (after !== undefined && (options.reverse ? compareKeys(sk, after) >= 0 : compareKeys(sk, after) <= 0)) continue;
      const stored = this.live(pk, sk);
      if (!stored) continue;
      if (items.length === limit) {
        more = true;
        break;
      }
      items.push(this.toDoc<T>(pk, sk, stored));
    }
    const last = items[items.length - 1];
    return more && last ? { items, cursor: encodeCursor(last.sk) } : { items };
  }

  async transact(pk: string, ops: TransactOp[]): Promise<void> {
    assertKey(pk, "pk");
    assertTransact(ops);
    const encoded = ops.map((op) => (op.type === "put" ? encodeData(op.data) : ""));
    for (const op of ops) this.check(pk, op.sk, op.condition);
    ops.forEach((op, index) => {
      if (op.type === "put") this.write(pk, op.sk, encoded[index]!, op.expiresAt);
      else if (op.type === "delete") this.partitions.get(pk)?.delete(op.sk);
    });
  }

  async ping(): Promise<void> {}
  async close(): Promise<void> {}
}

/** Byte-order comparison. Keys are ASCII, so code unit order is byte order. */
export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function encodeCursor(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): string {
  const value = Buffer.from(cursor, "base64url").toString("utf8");
  if (!value || encodeCursor(value) !== cursor) throw new StorageError("invalid_cursor", "Invalid cursor");
  return value;
}

type StoredObject = { bytes: Uint8Array; info: ObjectInfo };

/** Reference implementation of ObjectStore, held in memory. */
export class MemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, StoredObject>();
  private readonly now: () => number;
  private counter = 0;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options: ObjectPutOptions = {}): Promise<ObjectInfo> {
    assertObjectKey(key);
    const metadata = normalizeMetadata(options.metadata);
    const bytes = body instanceof Uint8Array ? body.slice() : await readAll(body);
    if (options.ifAbsent && this.objects.has(key)) throw new ConditionFailedError(`${key} already exists`);
    const info: ObjectInfo = { key, size: bytes.byteLength, etag: `m${++this.counter}`, updatedAt: this.now(), metadata };
    if (options.contentType !== undefined) info.contentType = options.contentType;
    this.objects.set(key, { bytes, info });
    return structuredClone(info);
  }

  async get(key: string, options: ObjectGetOptions = {}): Promise<ObjectBody | null> {
    assertObjectKey(key);
    const stored = this.objects.get(key);
    // An invalid range is refused whether or not the object exists.
    const span = options.range && resolveObjectRange(options.range, stored?.bytes.byteLength ?? 0);
    if (!stored) return null;
    const bytes = !options.range ? stored.bytes : span ? stored.bytes.subarray(span.start, span.end + 1) : new Uint8Array();
    return {
      ...structuredClone(stored.info),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice());
          controller.close();
        },
      }),
      bytes: async () => bytes.slice(),
    };
  }

  async head(key: string): Promise<ObjectInfo | null> {
    assertObjectKey(key);
    const stored = this.objects.get(key);
    return stored ? structuredClone(stored.info) : null;
  }

  async delete(key: string): Promise<boolean> {
    assertObjectKey(key);
    return this.objects.delete(key);
  }

  async list(prefix: string, options: ObjectListOptions = {}): Promise<{ items: ObjectInfo[]; cursor?: string }> {
    const limit = clampLimit(options.limit);
    const after = options.cursor ? decodeCursor(options.cursor) : undefined;
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort(compareKeys);
    const items: ObjectInfo[] = [];
    let more = false;
    for (const key of keys) {
      if (after !== undefined && compareKeys(key, after) <= 0) continue;
      if (items.length === limit) {
        more = true;
        break;
      }
      items.push(structuredClone(this.objects.get(key)!.info));
    }
    const last = items[items.length - 1];
    return more && last ? { items, cursor: encodeCursor(last.key) } : { items };
  }

  async signedUrl(): Promise<string | null> {
    return null;
  }

  async ping(): Promise<void> {}
  async close(): Promise<void> {}
}

const METADATA_KEY = /^[a-z0-9-]{1,64}$/;

/** Validates object metadata the same way for every adapter. */
export function normalizeMetadata(metadata: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(metadata ?? {})) {
    if (!METADATA_KEY.test(name) || typeof value !== "string" || !/^[\x20-\x7e]{0,1024}$/.test(value)) {
      throw new StorageError("invalid_metadata", `Invalid metadata entry: ${name}`);
    }
    result[name] = value;
  }
  return result;
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
