import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Bucket, type FileMetadata, Storage } from "@google-cloud/storage";
import {
  assertObjectKey,
  clampLimit,
  ConditionFailedError,
  decodeCursor,
  encodeCursor,
  normalizeMetadata,
  type ObjectBody,
  type ObjectInfo,
  type ObjectListOptions,
  type ObjectPutOptions,
  type ObjectStore,
  readAll,
  StorageError,
} from "@botyard/core";
import { status, storageFailure } from "./errors.ts";

interface Options {
  bucket: string;
  prefix?: string;
  projectId?: string;
  apiEndpoint?: string;
  keyFilename?: string;
  storage?: Storage;
  now?: () => number;
}

export class GcsObjectStore implements ObjectStore {
  private readonly bucket: Bucket;
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly unsigned: boolean;

  constructor(options: Options) {
    if (!options.bucket) throw new StorageError("invalid_bucket", "Set the Cloud Storage bucket name.");
    const apiEndpoint = options.apiEndpoint ?? process.env.STORAGE_EMULATOR_HOST;
    const storage = options.storage ??
      new Storage({ projectId: options.projectId, apiEndpoint, keyFilename: options.keyFilename });
    // SDK 7 treats STORAGE_EMULATOR_HOST as a full JSON API base for metadata
    // but as an origin for uploads. Supply the JSON API path on our client.
    if (!options.storage && apiEndpoint && process.env.STORAGE_EMULATOR_HOST) {
      storage.baseUrl = storage.apiEndpoint + "/storage/v1";
    }
    this.bucket = storage.bucket(options.bucket);
    const prefix = options.prefix?.replace(/\/+$/, "");
    this.prefix = prefix ? prefix + "/" : "";
    this.now = options.now ?? Date.now;
    this.unsigned = storage.customEndpoint && !storage.useAuthWithCustomEndpoint;
  }

  private file(key: string) {
    assertObjectKey(key);
    return this.bucket.file(this.prefix + key);
  }

  private info(key: string, m: FileMetadata): ObjectInfo {
    return {
      key,
      size: Number(m.size),
      etag: String(m.generation ?? m.etag),
      updatedAt: Date.parse(m.updated ?? m.timeCreated!),
      contentType: m.contentType,
      metadata: Object.fromEntries(Object.entries(m.metadata ?? {}).map(([k, v]) => [k, String(v)])),
    };
  }

  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options: ObjectPutOptions = {}) {
    const file = this.file(key);
    const metadata = normalizeMetadata(options.metadata);
    try {
      const sink = file.createWriteStream({
        resumable: !(body instanceof Uint8Array && body.byteLength <= 1024 * 1024),
        chunkSize: 8 * 1024 * 1024,
        metadata: { contentType: options.contentType ?? "application/octet-stream", metadata },
        preconditionOpts: options.ifAbsent ? { ifGenerationMatch: 0 } : undefined,
      });
      const source = body instanceof Uint8Array
        ? Readable.from([body])
        : Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>);
      await pipeline(source, sink);
      return this.info(key, file.metadata);
    } catch (error) {
      if (options.ifAbsent && status(error) === 412) throw new ConditionFailedError("The object already exists.");
      storageFailure("Cloud Storage upload", error);
    }
  }

  async head(key: string) {
    const file = this.file(key);
    try {
      return this.info(key, (await file.getMetadata())[0]);
    } catch (error) {
      if (status(error) === 404) return null;
      storageFailure("Cloud Storage metadata read", error);
    }
  }

  async get(key: string): Promise<ObjectBody | null> {
    const info = await this.head(key);
    if (!info) return null;
    // Pin the download so a concurrent overwrite cannot mix metadata and bytes.
    const file = this.bucket.file(this.prefix + key, { generation: info.etag });
    async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        yield* file.createReadStream({ decompress: false });
      } catch (error) {
        storageFailure("Cloud Storage download", error);
      }
    }
    const body = Readable.toWeb(Readable.from(chunks(), { highWaterMark: 1 })) as ReadableStream<Uint8Array>;
    return { ...info, body, bytes: () => readAll(body) };
  }

  async delete(key: string) {
    const file = this.file(key);
    try {
      await file.delete();
      return true;
    } catch (error) {
      if (status(error) === 404) return false;
      storageFailure("Cloud Storage deletion", error);
    }
  }

  async list(prefix: string, options: ObjectListOptions = {}) {
    const maxResults = clampLimit(options.limit);
    const pageToken = options.cursor && decodeCursor(options.cursor);
    try {
      const [files, nextPage] = await this.bucket.getFiles({
        prefix: this.prefix + prefix,
        autoPaginate: false,
        maxResults,
        pageToken,
      });
      const items = files.map((f) => this.info(f.name.slice(this.prefix.length), f.metadata));
      const next = nextPage?.pageToken;
      return next ? { items, cursor: encodeCursor(next) } : { items };
    } catch (error) {
      storageFailure("Cloud Storage listing", error);
    }
  }

  async signedUrl(key: string, options: { method: "GET" | "PUT"; expiresInSeconds: number }) {
    const file = this.file(key);
    if (this.unsigned) return null;
    try {
      const now = this.now();
      const [url] = await file.getSignedUrl({
        version: "v4",
        action: options.method === "GET" ? "read" : "write",
        accessibleAt: new Date(now),
        expires: now + 1000 * options.expiresInSeconds,
      });
      return url;
    } catch (error) {
      if (
        error instanceof Error &&
        /cannot sign|client_email|default credentials|iam\.serviceAccounts\.signBlob|permission.*denied/i.test(
          error.message,
        )
      ) return null;
      storageFailure("Cloud Storage URL signing", error);
    }
  }

  async ping() {
    const key = `health/${crypto.randomUUID()}`;
    await this.put(key, new Uint8Array(), { ifAbsent: true });
    await this.delete(key);
  }

  async close() {}
}
