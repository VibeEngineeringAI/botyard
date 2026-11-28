/**
 * Storage contracts.
 *
 * Every persistent thing in Botyard goes through these two interfaces, so the
 * same server runs on a laptop (SQLite + disk) and on AWS (DynamoDB + S3),
 * Google Cloud (Firestore + Cloud Storage) or Azure (Cosmos DB + Blob Storage).
 *
 * The contract is deliberately the intersection of what those three document
 * databases can do cheaply and correctly. If you are tempted to add a method,
 * check that DynamoDB, Firestore AND Cosmos DB can all implement it without a
 * scan, a cross-partition transaction or a secondary index.
 *
 * The executable version of this contract is the conformance suite in
 * `@botyard/core/testing`. An adapter is correct when that suite passes.
 */

/** Allowed key characters. Plain ASCII so every backend sorts keys the same way (byte order). */
export const KEY_PATTERN = /^[A-Za-z0-9#_\-.:@/]{1,512}$/;

/** Largest serialized `data` an adapter must accept. Bigger payloads belong in the ObjectStore. */
export const MAX_DOC_BYTES = 256 * 1024;

/** Largest number of operations in one `transact` call. */
export const MAX_TRANSACT_OPS = 25;

/**
 * Largest total serialized `data` across the puts of one `transact` call.
 * Cosmos DB caps a transactional batch at 2 MB and DynamoDB a transaction at
 * 4 MB, so 25 documents that are each within MAX_DOC_BYTES can still be too
 * much together.
 */
export const MAX_TRANSACT_BYTES = 1024 * 1024;

export interface Doc<T = unknown> {
  /** Partition key. All documents of one partition can be queried and transacted together. */
  pk: string;
  /** Sort key, unique within the partition. Queries return documents ordered by it (byte order). */
  sk: string;
  /** JSON-serializable object. No undefined, Date, Map, bigint or binary values. */
  data: T;
  /** Starts at 1, goes up by one on every successful put of this key. */
  version: number;
  /** Epoch milliseconds of the last put. */
  updatedAt: number;
  /** Epoch milliseconds. At or after this time the document reads as absent, even if the backend has not deleted it yet. */
  expiresAt?: number;
}

/**
 * - `"absent"`: the key must not exist (an expired document counts as absent).
 * - `"exists"`: the key must exist and not be expired.
 * - `{ version }`: the key must exist, not be expired, and be at exactly this version.
 */
export type Condition = "absent" | "exists" | { version: number };

export interface PutOptions {
  condition?: Condition;
  /** Epoch milliseconds after which the document reads as absent. Omit for no expiry (also clears an earlier expiry). */
  expiresAt?: number;
}

export interface DeleteOptions {
  condition?: Exclude<Condition, "absent">;
}

export interface QueryOptions {
  /** Only sort keys starting with this prefix. */
  prefix?: string;
  /** Inclusive lower bound on the sort key. */
  from?: string;
  /** Exclusive upper bound on the sort key. */
  to?: string;
  /** Page size, 1..1000. Default 100. */
  limit?: number;
  /** Opaque cursor from a previous page of the same query. */
  cursor?: string;
  /** Descending sort key order. */
  reverse?: boolean;
}

export interface QueryResult<T> {
  items: Doc<T>[];
  /** Present when more documents may follow. Absent on the last page. */
  cursor?: string;
}

export type TransactOp =
  | { type: "put"; sk: string; data: unknown; condition?: Condition; expiresAt?: number }
  | { type: "delete"; sk: string; condition?: Exclude<Condition, "absent"> }
  | { type: "check"; sk: string; condition: Condition };

export interface DocumentStore {
  /** Strongly consistent read. Returns null for a missing or expired document. */
  get<T = unknown>(pk: string, sk: string): Promise<Doc<T> | null>;

  /**
   * Writes the document and returns it as stored.
   * Throws `ConditionFailedError` when `condition` does not hold; nothing is written in that case.
   * The check and the write are atomic.
   */
  put<T = unknown>(pk: string, sk: string, data: T, options?: PutOptions): Promise<Doc<T>>;

  /**
   * Deletes the document. Resolves true when a live document was removed, false when there was none.
   * Throws `ConditionFailedError` when `condition` does not hold.
   */
  delete(pk: string, sk: string, options?: DeleteOptions): Promise<boolean>;

  /** Strongly consistent, ordered listing of one partition. Never returns expired documents. */
  query<T = unknown>(pk: string, options?: QueryOptions): Promise<QueryResult<T>>;

  /**
   * Applies up to MAX_TRANSACT_OPS operations on ONE partition, all or nothing.
   * Each sort key may appear at most once, and the puts together may carry at
   * most MAX_TRANSACT_BYTES of data. Throws `ConditionFailedError` if any condition fails.
   * (One partition only, because Cosmos DB cannot transact across partitions.)
   */
  transact(pk: string, ops: TransactOp[]): Promise<void>;

  /** Cheap round trip that proves the backend is reachable and writable. */
  ping(): Promise<void>;

  close(): Promise<void>;
}

export class ConditionFailedError extends Error {
  readonly code = "condition_failed";
  constructor(message = "Condition failed") {
    super(message);
    this.name = "ConditionFailedError";
  }
}

export class StorageError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

/** Throws StorageError("invalid_key") unless the key is allowed. Adapters call this on every pk and sk. */
export function assertKey(key: string, what = "key"): void {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    throw new StorageError("invalid_key", `Invalid ${what}: ${JSON.stringify(key)}`);
  }
}

/** Serializes `data`, enforcing the JSON-only and size rules. Returns the JSON text. */
export function encodeData(data: unknown): string {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new StorageError("invalid_data", "Document data must be a JSON object");
  }
  const text = JSON.stringify(data);
  if (new TextEncoder().encode(text).byteLength > MAX_DOC_BYTES) {
    throw new StorageError("too_large", `Document exceeds ${MAX_DOC_BYTES} bytes; store the payload in the ObjectStore`);
  }
  return text;
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new StorageError("invalid_limit", "limit must be an integer between 1 and 1000");
  }
  return limit;
}

export function assertTransact(ops: TransactOp[]): void {
  if (ops.length === 0) throw new StorageError("invalid_transact", "transact needs at least one operation");
  if (ops.length > MAX_TRANSACT_OPS) {
    throw new StorageError("invalid_transact", `transact takes at most ${MAX_TRANSACT_OPS} operations`);
  }
  const seen = new Set<string>();
  let bytes = 0;
  for (const op of ops) {
    assertKey(op.sk, "sk");
    if (seen.has(op.sk)) throw new StorageError("invalid_transact", `Sort key appears twice: ${op.sk}`);
    seen.add(op.sk);
    if (op.type === "put") bytes += new TextEncoder().encode(encodeData(op.data)).byteLength;
  }
  if (bytes > MAX_TRANSACT_BYTES) {
    throw new StorageError("too_large", `Transaction carries ${bytes} bytes of data; the limit is ${MAX_TRANSACT_BYTES}`);
  }
}

// ---------------------------------------------------------------------------
// Object storage
// ---------------------------------------------------------------------------

/** Object keys: slash-separated ASCII path, no leading slash, no empty or dot segments. */
export const OBJECT_KEY_PATTERN = /^(?!\/)(?!.*\/\/)(?!.*(^|\/)\.{1,2}(\/|$))[A-Za-z0-9_\-.:@/]{1,900}(?<!\/)$/;

export interface ObjectInfo {
  key: string;
  size: number;
  /** Opaque change token. Changes whenever the content changes. */
  etag: string;
  /** Epoch milliseconds. */
  updatedAt: number;
  contentType?: string;
  /** Small string map. Keys are lowercase ASCII letters, digits and dashes. */
  metadata: Record<string, string>;
}

export interface ObjectBody extends ObjectInfo {
  body: ReadableStream<Uint8Array>;
  /** Reads the whole object into memory. Use only for small objects. */
  bytes(): Promise<Uint8Array>;
}

/**
 * Which bytes `get` reads: `start` to `end`, both counted from 0 and both included. Without `end`,
 * or with one past the last byte, the read goes to the end of the object. A `start` at or past the
 * end of the object gives an empty body. `start` and `end` must be whole numbers, `0 <= start <= end`;
 * anything else rejects with StorageError("invalid_range").
 */
export interface ObjectRange {
  start: number;
  end?: number;
}

export interface ObjectGetOptions {
  /** Read only part of the object. `size` in the result is still the size of the whole object. */
  range?: ObjectRange;
}

/** The bytes a range covers in an object of `size` bytes, or null when it covers none. Throws on an invalid range. */
export function resolveObjectRange(range: ObjectRange, size: number): { start: number; end: number } | null {
  const { start, end } = range;
  if (!Number.isSafeInteger(start) || start < 0 || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
    throw new StorageError("invalid_range", "An object range needs whole numbers with 0 <= start <= end.");
  }
  if (start >= size) return null;
  return { start, end: end === undefined ? size - 1 : Math.min(end, size - 1) };
}

export interface ObjectPutOptions {
  contentType?: string;
  metadata?: Record<string, string>;
  /** Fail with ConditionFailedError if the key already exists. */
  ifAbsent?: boolean;
  /** Abort an in-flight upload when signaled. */
  signal?: AbortSignal;
}

/**
 * A listed object. Listing gives what the backend returns in one listing call;
 * `contentType` and `metadata` may be missing (S3 needs a request per object
 * for them). Use `head` when they are needed.
 */
export type ObjectListItem = Pick<ObjectInfo, "key" | "size" | "etag" | "updatedAt"> & Partial<Pick<ObjectInfo, "contentType" | "metadata">>;

export interface ObjectListOptions {
  limit?: number;
  cursor?: string;
}

export interface ObjectStore {
  /** Stores the object, replacing any earlier one. Streams are consumed fully; no size limit beyond the backend's. */
  put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options?: ObjectPutOptions): Promise<ObjectInfo>;
  /** The object, or with `options.range` only those bytes of it (`body` and `bytes()` then hold just the range). */
  get(key: string, options?: ObjectGetOptions): Promise<ObjectBody | null>;
  head(key: string): Promise<ObjectInfo | null>;
  /** Resolves true when an object was removed, false when there was none. */
  delete(key: string): Promise<boolean>;
  /** Keys starting with `prefix`, in ascending key order. */
  list(prefix: string, options?: ObjectListOptions): Promise<{ items: ObjectListItem[]; cursor?: string }>;
  /** A time-limited URL for direct download or upload. Null when the backend cannot make one. */
  signedUrl(key: string, options: { method: "GET" | "PUT"; expiresInSeconds: number }): Promise<string | null>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function assertObjectKey(key: string): void {
  if (typeof key !== "string" || !OBJECT_KEY_PATTERN.test(key)) {
    throw new StorageError("invalid_key", `Invalid object key: ${JSON.stringify(key)}`);
  }
}

/**
 * What a storage package exports as its default export, so the server can load
 * a backend by name without importing every cloud SDK.
 */
export interface StoragePlugin {
  /** Driver name -> factory, e.g. `{ dynamodb: (env) => ... }`. */
  documentStores?: Record<string, (env: Record<string, string | undefined>) => Promise<DocumentStore>>;
  /** Driver name -> factory, e.g. `{ s3: (env) => ... }`. */
  objectStores?: Record<string, (env: Record<string, string | undefined>) => Promise<ObjectStore>>;
  /** Environment variables each driver reads, for the settings screen and docs. */
  env: Record<string, { name: string; required: boolean; description: string; secret?: boolean }[]>;
}
