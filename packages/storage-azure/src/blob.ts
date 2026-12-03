import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  BlobServiceClient,
  type BlockBlobClient,
  type BlockBlobParallelUploadOptions,
  BlobSASPermissions,
  AnonymousCredential,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import { DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import {
  assertObjectKey,
  clampLimit,
  ConditionFailedError,
  decodeCursor,
  encodeCursor,
  normalizeMetadata,
  readAll,
  resolveObjectRange,
  StorageError,
  type ObjectBody,
  type ObjectGetOptions,
  type ObjectInfo,
  type ObjectListOptions,
  type ObjectPutOptions,
  type ObjectStore,
} from "@botyard/core";
import { azure, status } from "./common.ts";

type BlobOptions = {
  container: string;
  prefix?: string;
  now?: () => number;
  createIfMissing?: boolean;
} & (
  | { connectionString: string }
  | { accountUrl: string; credential?: TokenCredential | StorageSharedKeyCredential | AnonymousCredential }
);

export function metadataName(key: string) {
  return "m" + key.replaceAll("-", "_");
}
export function metadataKey(name: string) {
  return name.slice(1).replaceAll("_", "-");
}

function isInvalidContinuationToken(error: unknown): boolean {
  if (status(error) !== 400 || !error || typeof error !== "object") return false;
  const err = error as { code?: unknown; message?: unknown; details?: unknown };
  const details = err.details && typeof err.details === "object"
    ? err.details as { errorCode?: unknown; QueryParameterName?: unknown; queryParameterName?: unknown; message?: unknown }
    : undefined;
  const errorCode = typeof details?.errorCode === "string"
    ? details.errorCode
    : typeof err.code === "string"
      ? err.code
      : "";
  if (errorCode === "InvalidMarker") return true;
  const paramName = typeof details?.QueryParameterName === "string"
    ? details.QueryParameterName
    : typeof details?.queryParameterName === "string"
      ? details.queryParameterName
      : "";
  if (/^marker$/i.test(paramName)) return true;
  const message = [err.message, details?.message].filter((v): v is string => typeof v === "string").join(" ");
  return (errorCode === "InvalidQueryParameterValue" || errorCode === "OutOfRangeInput") && /\bmarker\b|continuation[-_ ]?token/i.test(message);
}

type Properties = { etag?: string; lastModified?: Date; contentType?: string; contentLength?: number };
function info(key: string, props: Properties, metadata: Record<string, string> = {}): ObjectInfo {
  if (!props.etag || !props.lastModified || props.contentLength === undefined)
    throw new Error("Incomplete Azure blob properties.");
  return {
    key,
    size: props.contentLength,
    updatedAt: props.lastModified.getTime(),
    etag: props.etag.startsWith('"') ? props.etag : `"${props.etag}"`,
    contentType: props.contentType,
    metadata: Object.fromEntries(
      Object.entries(metadata)
        .filter(([name]) => /^m[a-z0-9_]+$/.test(name))
        .map(([name, value]) => [metadataKey(name), Buffer.from(value, "base64").toString()]),
    ),
  };
}

async function uploadStream(client: BlockBlobClient, body: ReadableStream<Uint8Array>, options: BlockBlobParallelUploadOptions) {
  const reader = body.getReader();
  const prefix = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  try {
    let next = await reader.read();
    while (!next.done && size + next.value.byteLength <= prefix.length) {
      prefix.set(next.value, size);
      size += next.value.byteLength;
      next = await reader.read();
    }
    if (next.done) return { result: await client.uploadData(prefix.subarray(0, size), options), size };
    async function* chunks() {
      if (size) yield prefix.subarray(0, size);
      while (!next.done) {
        size += next.value.byteLength;
        yield next.value;
        next = await reader.read();
      }
    }
    const source = Readable.from(chunks(), { objectMode: false });
    try {
      return { result: await client.uploadStream(source, 4 * 1024 * 1024, 4, options), size };
    } finally {
      source.destroy();
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export class AzureBlobObjectStore implements ObjectStore {
  private readonly service: BlobServiceClient;
  private readonly container;
  private readonly prefix: string;
  private readonly now;
  private readonly createIfMissing;
  private ready?: Promise<void>;

  constructor(options: BlobOptions) {
    this.service =
      "connectionString" in options
        ? BlobServiceClient.fromConnectionString(options.connectionString)
        : new BlobServiceClient(options.accountUrl, options.credential ?? new DefaultAzureCredential());
    this.container = this.service.getContainerClient(options.container);
    this.prefix = options.prefix ?? "";
    this.now = options.now ?? Date.now;
    this.createIfMissing = options.createIfMissing;
  }

  private async init() {
    if (this.createIfMissing) {
      this.ready ??= this.container
        .createIfNotExists()
        .then(() => {})
        .catch((error) => {
          this.ready = undefined;
          throw error;
        });
      await this.ready;
    }
  }

  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options: ObjectPutOptions = {}) {
    assertObjectKey(key);
    const metadata = normalizeMetadata(options.metadata);
    const headers = Object.fromEntries(
      Object.entries(metadata).map(([k, v]) => [metadataName(k), Buffer.from(v).toString("base64")]),
    );
    return azure("upload the blob", async () => {
      await this.init();
      const client = this.container.getBlockBlobClient(this.prefix + key);
      const contentType = options.contentType ?? "application/octet-stream";
      const upload = {
        metadata: headers,
        blobHTTPHeaders: { blobContentType: contentType },
        conditions: options.ifAbsent ? { ifNoneMatch: "*" } : undefined,
      };
      try {
        const { size, result } = body instanceof Uint8Array
          ? { size: body.byteLength, result: await client.uploadData(body, upload) }
          : await uploadStream(client, body, upload);
        return { key, size, updatedAt: result.lastModified!.getTime(), etag: result.etag!, contentType, metadata };
      } catch (error) {
        if (options.ifAbsent && [409, 412].includes(status(error) ?? 0)) throw new ConditionFailedError();
        throw error;
      }
    });
  }

  async get(key: string, options: ObjectGetOptions = {}): Promise<ObjectBody | null> {
    assertObjectKey(key);
    const { range } = options;
    // An invalid range is refused before any request, so also for a missing object.
    if (range) resolveObjectRange(range, 0);
    return azure("download the blob", async () => {
      await this.init();
      const client = this.container.getBlobClient(this.prefix + key);
      // Azure clamps a count past the end of the blob itself, so one request serves every range that
      // holds bytes. A start at or past the end (any range of an empty blob) is answered with 416;
      // the properties then describe the blob. An overwrite between the two requests can leave bytes
      // in the range after all, and then the read is repeated.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const count = range?.end === undefined ? undefined : range.end - range.start + 1;
          const response = await client.download(range?.start, count);
          const object = info(key, response, response.metadata);
          const body = Readable.toWeb(response.readableStreamBody as Readable) as ReadableStream<Uint8Array>;
          // contentLength counts the bytes of a range; the blob's size is the total in `bytes 0-9/200`.
          // A whole read, also one from 0 without an end (the SDK sends that without a range), has none.
          if (response.contentRange !== undefined) {
            const total = /^bytes \d+-\d+\/(\d+)$/.exec(response.contentRange)?.[1];
            if (total === undefined) throw new Error("Unreadable Azure blob content range.");
            object.size = Number(total);
          }
          return { ...object, body, bytes: () => readAll(body) };
        } catch (error) {
          if (status(error) === 404) return null;
          if (!range || status(error) !== 416) throw error;
          const props = await client.getProperties().catch((failure: unknown) => {
            if (status(failure) === 404) return null;
            throw failure;
          });
          if (!props) return null;
          const object = info(key, props, props.metadata);
          if (resolveObjectRange(range, object.size)) continue;
          const body = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
          return { ...object, body, bytes: async () => new Uint8Array() };
        }
      }
      throw new StorageError("azure_error", "Azure could not download the blob: its size kept changing.");
    });
  }

  async head(key: string) {
    assertObjectKey(key);
    return azure("read the blob properties", async () => {
      await this.init();
      try {
        const props = await this.container.getBlobClient(this.prefix + key).getProperties();
        return info(key, props, props.metadata);
      } catch (error) {
        if (status(error) === 404) return null;
        throw error;
      }
    });
  }

  async delete(key: string) {
    assertObjectKey(key);
    return azure("delete the blob", async () => {
      await this.init();
      return (await this.container.getBlobClient(this.prefix + key).deleteIfExists()).succeeded;
    });
  }

  async list(prefix: string, options: ObjectListOptions = {}) {
    const maxPageSize = clampLimit(options.limit);
    const continuationToken = options.cursor ? decodeCursor(options.cursor) : undefined;
    return azure("list the blobs", async () => {
      await this.init();
      const pages = this.container
        .listBlobsFlat({ prefix: this.prefix + prefix, includeMetadata: true })
        .byPage({ maxPageSize, continuationToken });
      let page;
      try {
        page = await pages.next();
      } catch (error) {
        if (continuationToken && isInvalidContinuationToken(error)) {
          throw new StorageError("invalid_cursor", "The Azure Blob listing cursor is invalid or expired.");
        }
        throw error;
      }
      if (page.done) return { items: [] };
      const value = page.value;
      const items = value.segment.blobItems.map((blob) =>
        info(blob.name.slice(this.prefix.length), blob.properties, blob.metadata),
      );
      return value.continuationToken ? { items, cursor: encodeCursor(value.continuationToken) } : { items };
    });
  }

  async signedUrl(key: string, options: { method: "GET" | "PUT"; expiresInSeconds: number }) {
    assertObjectKey(key);
    return azure("sign the blob URL", async () => {
      const credential = this.service.credential;
      if (credential instanceof AnonymousCredential) return null;
      const now = this.now();
      const sas = {
        startsOn: new Date(now - 60_000),
        expiresOn: new Date(now + options.expiresInSeconds * 1000),
        permissions: BlobSASPermissions.parse(options.method === "GET" ? "r" : "w"),
      };
      const blob = this.container.getBlobClient(this.prefix + key);
      if (credential instanceof StorageSharedKeyCredential) return blob.generateSasUrl(sas);
      try {
        const delegation = await this.service.getUserDelegationKey(sas.startsOn, sas.expiresOn);
        return await blob.generateUserDelegationSasUrl(sas, delegation);
      } catch (error) {
        if (status(error) === 403) return null;
        throw error;
      }
    });
  }

  async ping() {
    const key = "ping/" + randomUUID();
    await this.put(key, new Uint8Array(0), { ifAbsent: true });
    await this.delete(key);
  }

  async close() {}
}
