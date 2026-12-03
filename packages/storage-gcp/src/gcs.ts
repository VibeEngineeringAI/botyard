import { once } from "node:events";
import type { IncomingMessage } from "node:http";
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
  type ObjectGetOptions,
  type ObjectInfo,
  type ObjectListOptions,
  type ObjectPutOptions,
  type ObjectRange,
  type ObjectStore,
  readAll,
  resolveObjectRange,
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

function isInvalidPageToken(error: unknown): boolean {
  if (status(error) !== 400 || !error || typeof error !== "object") return false;
  const err = error as { message?: unknown; errors?: unknown };
  if (typeof err.message === "string" && /page[-_ ]?token/i.test(err.message)) return true;
  if (Array.isArray(err.errors)) {
    for (const inner of err.errors) {
      if (!inner || typeof inner !== "object") continue;
      const item = inner as { location?: unknown; message?: unknown };
      if (typeof item.location === "string" && /^page[-_]?token$/i.test(item.location)) return true;
      if (typeof item.message === "string" && /page[-_ ]?token/i.test(item.message)) return true;
    }
  }
  return false;
}

function downloadBody(stream: Readable) {
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      yield* stream;
    } catch (error) {
      storageFailure("Cloud Storage download", error);
    }
  }
  const body = Readable.toWeb(Readable.from(chunks(), { highWaterMark: 1 })) as ReadableStream<Uint8Array>;
  return { body, bytes: () => readAll(body) };
}

export class GcsObjectStore implements ObjectStore {
  private readonly bucket: Bucket;
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly unsigned: boolean;
  private readonly xmlEndpoint?: string;
  private readonly recent = new Map<string, { metageneration: string; info: ObjectInfo }>();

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
    if (!storage.customEndpoint) this.xmlEndpoint = storage.apiEndpoint;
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
    const info = {
      key,
      size: Number(m.size),
      etag: String(m.generation ?? m.etag),
      updatedAt: Date.parse(m.updated ?? m.timeCreated!),
      contentType: m.contentType,
      metadata: Object.fromEntries(Object.entries(m.metadata ?? {}).map(([k, v]) => [k, String(v)])),
    };
    if (m.generation && m.metageneration) {
      this.recent.delete(key);
      if (this.recent.size >= 128) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(key, { metageneration: String(m.metageneration), info: { ...info, metadata: { ...info.metadata } } });
    }
    return info;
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

  async get(key: string, options: ObjectGetOptions = {}): Promise<ObjectBody | null> {
    const file = this.file(key);
    const { range } = options;
    // An invalid range is refused before any request, so also for a missing object.
    if (range) resolveObjectRange(range, 0);
    if (this.xmlEndpoint) {
      // XML GET includes object headers and custom metadata alongside the bytes.
      // Keep the SDK's authenticated, checksum-verified streaming download. Cloud Storage's
      // checksums cover the whole object, so the SDK verifies whole reads only, never a range.
      const uri = `${this.xmlEndpoint}/${encodeURIComponent(this.bucket.name)}/${encodeURIComponent(file.name)}`;
      file.interceptors.push({ request: opts => {
        const { alt, ...qs } = opts.qs ?? {};
        return { ...opts, uri, qs, gzip: false };
      } });
      // Cloud Storage clamps an end past the object itself.
      const span = range && { start: range.start, end: range.end };
      const stream = file.createReadStream({ decompress: false, ...span });
      const response = once(stream, "response");
      const download = downloadBody(stream);
      try {
        const [res] = await response as [IncomingMessage];
        if (res.statusCode === 404) {
          stream.destroy();
          return null;
        }
        // A start at or past the end (any range of an empty object) is answered with 416, or the
        // range is passed over with 200. Neither holds the range, so it is read against the metadata.
        if (range && (res.statusCode === 416 || res.statusCode === 200)) {
          stream.destroy();
          return this.pinned(key, range);
        }
        if (res.statusCode !== (range ? 206 : 200)) throw new Error("Unexpected Cloud Storage download response.");
        const headers = res.headers;
        const generation = headers["x-goog-generation"];
        if (typeof generation !== "string") throw new Error("Cloud Storage omitted the object generation.");
        const metageneration = headers["x-goog-metageneration"];
        const cached = this.recent.get(key);
        let info: ObjectInfo;
        if (cached && cached.info.etag === generation && cached.metageneration === metageneration) {
          info = { ...cached.info, metadata: { ...cached.info.metadata } };
        } else {
          // Content-Length counts the bytes of a range; the object's size is the total in `bytes 0-9/200`.
          const size = Number(range
            ? /^bytes \d+-\d+\/(\d+)$/.exec(headers["content-range"] ?? "")?.[1]
            : headers["content-length"]);
          const updatedAt = Date.parse(headers["last-modified"] ?? "");
          // HTTP strips surrounding whitespace from metadata values. For a cold
          // object with custom metadata use the exact values from that generation.
          if (Object.keys(headers).some(k => k.startsWith("x-goog-meta-")) || headers["x-goog-missing-meta"] ||
            !Number.isFinite(size) || !Number.isFinite(updatedAt)) {
            const pinned = this.bucket.file(file.name, { generation });
            const metadata = await pinned.getMetadata({ generation, ...(metageneration && { ifMetagenerationMatch: metageneration }) })
              .catch(error => storageFailure("Cloud Storage metadata read", error));
            info = this.info(key, metadata[0]);
          } else {
            info = { key, size, updatedAt, etag: generation, contentType: headers["content-type"], metadata: {} };
          }
        }
        return { ...info, ...download };
      } catch (error) {
        stream.destroy();
        if (status(error) === 404) return null;
        storageFailure("Cloud Storage download", error);
      }
    }
    // Custom JSON endpoints, including the emulator, need a generation-pinned media read.
    return this.pinned(key, range);
  }

  private async pinned(key: string, range?: ObjectRange): Promise<ObjectBody | null> {
    const info = await this.head(key);
    if (!info) return null;
    const span = range && resolveObjectRange(range, info.size);
    if (span === null) {
      const body = new ReadableStream<Uint8Array>({ start: controller => controller.close() });
      return { ...info, body, bytes: async () => new Uint8Array() };
    }
    // Pin the download so a concurrent overwrite cannot mix metadata and bytes.
    const file = this.bucket.file(this.prefix + key, { generation: info.etag });
    // A range is not checksum-verified: Cloud Storage's checksums cover the whole object.
    return { ...info, ...downloadBody(file.createReadStream({ decompress: false, ...span })) };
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
      if (pageToken && isInvalidPageToken(error)) {
        throw new StorageError("invalid_cursor", "The Cloud Storage listing cursor is invalid or expired.", { cause: error });
      }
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
