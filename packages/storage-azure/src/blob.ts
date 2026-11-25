import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  BlobServiceClient,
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
      let size = 0;
      async function* count() {
        if (body instanceof Uint8Array) {
          size = body.byteLength;
          yield body;
        } else
          for await (const chunk of body) {
            size += chunk.byteLength;
            yield chunk;
          }
      }
      const stream = Readable.from(count(), { objectMode: false });
      const contentType = options.contentType ?? "application/octet-stream";
      try {
        const result = await this.container
          .getBlockBlobClient(this.prefix + key)
          .uploadStream(stream, 4 * 1024 * 1024, 4, {
            metadata: headers,
            blobHTTPHeaders: { blobContentType: contentType },
            conditions: options.ifAbsent ? { ifNoneMatch: "*" } : undefined,
          });
        return { key, size, updatedAt: result.lastModified!.getTime(), etag: result.etag!, contentType, metadata };
      } catch (error) {
        if (options.ifAbsent && [409, 412].includes(status(error) ?? 0)) throw new ConditionFailedError();
        throw error;
      } finally {
        stream.destroy();
      }
    });
  }

  async get(key: string) {
    assertObjectKey(key);
    return azure("download the blob", async () => {
      await this.init();
      try {
        const response = await this.container.getBlobClient(this.prefix + key).download();
        const body = Readable.toWeb(response.readableStreamBody as Readable) as ReadableStream<Uint8Array>;
        return { ...info(key, response, response.metadata), body, bytes: () => readAll(body) };
      } catch (error) {
        if (status(error) === 404) return null;
        throw error;
      }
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
      const page = await pages.next();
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
