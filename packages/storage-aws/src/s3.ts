import {
  CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client, type BucketLocationConstraint, type S3ClientConfig,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  assertObjectKey, clampLimit, decodeCursor, encodeCursor, normalizeMetadata, readAll, StorageError,
  type ObjectBody, type ObjectInfo, type ObjectListOptions, type ObjectPutOptions, type ObjectStore,
} from "@botyard/core";
import { aws, failure, initializeOnce } from "./aws.ts";

type Options = Pick<S3ClientConfig, "credentials" | "region" | "endpoint" | "forcePathStyle"> & {
  bucket: string;
  client?: S3Client;
  prefix?: string;
  now?: () => number;
  createBucket?: boolean;
};

// HTTP trims whitespace at the edges of header values. Frame just those
// values and any literal value starting with the escape marker.
function headerValue(value: string) {
  return value.startsWith("~") || value.trim() !== value ? `~${value}~` : value;
}

function info(key: string, response: HeadObjectCommandOutput): ObjectInfo {
  return {
    key, size: response.ContentLength!, etag: response.ETag!, updatedAt: response.LastModified!.getTime(),
    contentType: response.ContentType,
    metadata: Object.fromEntries(Object.entries(response.Metadata ?? {}).map(([name, value]) =>
      [name, value.startsWith("~") && value.endsWith("~") ? value.slice(1, -1) : value])),
  };
}

async function nullable<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    const { name, $metadata } = failure(error);
    if (name !== "NoSuchBucket" && $metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  private readonly owned: boolean;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly ready: () => Promise<void>;

  constructor(options: Options) {
    this.client = options.client ?? new S3Client(options);
    this.owned = !options.client;
    this.bucket = options.bucket;
    this.prefix = options.prefix?.replace(/\/+$/, "") || "";
    if (this.prefix) this.prefix += "/";
    this.now = options.now ?? Date.now;
    this.ready = initializeOnce(async () => {
      if (options.createBucket) await aws("prepare the S3 bucket", () => this.prepare());
    });
  }

  private async prepare() {
    const Bucket = this.bucket;
    try {
      await this.client.send(new HeadBucketCommand({ Bucket }));
      return;
    } catch (error) {
      if (failure(error).$metadata?.httpStatusCode !== 404) throw error;
    }
    const region = await this.client.config.region();
    try {
      await this.client.send(new CreateBucketCommand({
        Bucket, ...(region !== "us-east-1" && { CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint } }),
      }));
    } catch (error) {
      if (failure(error).name !== "BucketAlreadyOwnedByYou") throw error;
    }
  }

  private location(key: string) {
    assertObjectKey(key);
    return { Bucket: this.bucket, Key: this.prefix + key };
  }

  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options: ObjectPutOptions = {}): Promise<ObjectInfo> {
    const location = this.location(key);
    const metadata = normalizeMetadata(options.metadata);
    const contentType = options.contentType ?? "application/octet-stream";
    const headers = Object.fromEntries(Object.entries(metadata).map(([name, value]) => [name, headerValue(value)]));
    const params = { ...location, ContentType: contentType, Metadata: headers, IfNoneMatch: options.ifAbsent ? "*" : undefined };
    await this.ready();
    return aws("upload the S3 object", async () => {
      let size = 0;
      let etag: string | undefined;
      if (body instanceof Uint8Array) {
        size = body.byteLength;
        const input = { ...params, Body: body };
        const result = size > 5 * 1024 * 1024
          ? await new Upload({ client: this.client, params: input }).done()
          : await this.client.send(new PutObjectCommand(input));
        etag = result.ETag;
      } else {
        const counted = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            size += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }));
        etag = (await new Upload({ client: this.client, params: { ...params, Body: counted } }).done()).ETag;
      }
      if (!etag) throw new StorageError("aws_error", "S3 omitted the upload ETag.");
      return { key, etag, size, updatedAt: this.now(), contentType, metadata };
    });
  }

  async get(key: string): Promise<ObjectBody | null> {
    const location = this.location(key);
    await this.ready();
    return aws("download the S3 object", async () => {
      const result = await nullable(this.client.send(new GetObjectCommand(location)));
      if (!result) return null;
      const body = result.Body!.transformToWebStream();
      return { ...info(key, result), body, bytes: () => readAll(body) };
    });
  }

  async head(key: string) {
    const location = this.location(key);
    await this.ready();
    const result = await aws("read S3 object metadata", () => nullable(this.client.send(new HeadObjectCommand(location))));
    return result ? info(key, result) : null;
  }

  async delete(key: string) {
    const location = this.location(key);
    // Some S3-compatible servers acknowledge DELETE even when the key was missing.
    if (!await this.head(key)) return false;
    return aws("delete the S3 object", async () => {
      try {
        return !!(await nullable(this.client.send(new DeleteObjectCommand({ ...location, IfMatch: "*" }))));
      } catch (error) {
        if (failure(error).$metadata?.httpStatusCode === 412) return false;
        throw error;
      }
    });
  }

  async list(prefix: string, options: ObjectListOptions = {}) {
    const limit = clampLimit(options.limit);
    const token = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    await this.ready();
    const page = await aws("list S3 objects", () => this.client.send(new ListObjectsV2Command({
      Bucket: this.bucket, Prefix: this.prefix + prefix, MaxKeys: limit, ContinuationToken: token,
    })));
    // ListObjectsV2 omits user metadata and content type. Bound concurrent HEADs.
    const rows = page.Contents ?? [];
    const items: ObjectInfo[] = [];
    for (let i = 0; i < rows.length; i += 16) {
      const batch = await Promise.all(rows.slice(i, i + 16).map(row => this.head(row.Key!.slice(this.prefix.length))));
      for (const entry of batch) if (entry) items.push(entry);
    }
    return { items, ...(page.NextContinuationToken && { cursor: encodeCursor(page.NextContinuationToken) }) };
  }

  async signedUrl(key: string, options: { method: "GET" | "PUT"; expiresInSeconds: number }) {
    const location = this.location(key);
    await this.ready();
    const signing = { expiresIn: options.expiresInSeconds, signingDate: new Date(this.now()) };
    if (options.method === "GET") {
      return aws("sign the S3 URL", () => getSignedUrl(this.client, new GetObjectCommand(location), signing));
    }
    const command = new PutObjectCommand(location);
    // The body will be supplied by the URL recipient. Signing the SDK's default
    // checksum of an empty body would prevent uploads with any other checksum.
    command.middlewareStack.add(next => async args => {
      const { headers } = args.request as { headers: Record<string, string> };
      delete headers["x-amz-checksum-crc32"];
      delete headers["x-amz-sdk-checksum-algorithm"];
      return next(args);
    }, { step: "build", priority: "low", name: "presignUnknownBody" });
    return aws("sign the S3 URL", () => getSignedUrl(this.client, command, signing));
  }

  async ping() {
    const key = `health/${crypto.randomUUID()}`;
    await this.put(key, new Uint8Array(), { ifAbsent: true });
    await this.delete(key);
  }

  async close() { if (this.owned) this.client.destroy(); }
}
