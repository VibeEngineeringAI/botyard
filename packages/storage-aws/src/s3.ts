import {
  AbortMultipartUploadCommand, CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client, type BucketLocationConstraint, type S3ClientConfig,
  type HeadObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  assertObjectKey, clampLimit, decodeCursor, encodeCursor, normalizeMetadata, readAll, resolveObjectRange, StorageError,
  type ObjectBody, type ObjectGetOptions, type ObjectInfo, type ObjectListOptions, type ObjectPutOptions, type ObjectRange,
  type ObjectStore,
} from "@botyard/core";
import { aws, failure, initializeOnce } from "./aws.ts";

type Options = Pick<S3ClientConfig, "credentials" | "region" | "endpoint" | "forcePathStyle"> & {
  bucket: string;
  client?: S3Client;
  prefix?: string;
  now?: () => number;
  createBucket?: boolean;
  /** Skip checking or creating the bucket during lazy initialization (useful for read-only / inspection modes). */
  skipBucketEnsure?: boolean;
  /** Reject mutating operations and skip bucket creation. */
  readOnly?: boolean;
};

export function openS3(
  env: Record<string, string | undefined>,
  options: { readOnly?: boolean; skipBucketEnsure?: boolean } = {},
): S3ObjectStore {
  const bucket = env.BOTYARD_S3_BUCKET;
  if (!bucket) throw new StorageError("configuration", "Set BOTYARD_S3_BUCKET before starting this driver.");
  const readOnly = options.readOnly === true;
  const skipBucketEnsure = options.skipBucketEnsure === true || readOnly;
  return new S3ObjectStore({
    bucket,
    region: env.AWS_REGION,
    prefix: env.BOTYARD_S3_PREFIX,
    endpoint: env.BOTYARD_S3_ENDPOINT,
    forcePathStyle: env.BOTYARD_S3_FORCE_PATH_STYLE === "1",
    createBucket: !skipBucketEnsure && env.BOTYARD_S3_CREATE_BUCKET === "1",
    skipBucketEnsure,
    readOnly,
  });
}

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

function emptyBody(): Pick<ObjectBody, "body" | "bytes"> {
  return { body: new ReadableStream({ start: controller => controller.close() }), bytes: async () => new Uint8Array() };
}

function isInvalidContinuationToken(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    name?: unknown;
    Code?: unknown;
    ArgumentName?: unknown;
    message?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const httpStatus = err.$metadata?.httpStatusCode;
  if (httpStatus !== undefined && httpStatus !== 400) return false;
  const code = typeof err.Code === "string" ? err.Code : typeof err.name === "string" ? err.name : "";
  if (code === "InvalidContinuationToken") return true;
  const argName = typeof err.ArgumentName === "string" ? err.ArgumentName : "";
  if (/^continuation[-_]?token$/i.test(argName)) return true;
  const message = typeof err.message === "string" ? err.message : "";
  return (code === "InvalidArgument" || code === "InvalidToken") && /continuation[-_ ]?token/i.test(message);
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
  private readonly readOnly: boolean;
  private readonly ready: () => Promise<void>;

  constructor(options: Options) {
    this.client = options.client ?? new S3Client(options);
    this.owned = !options.client;
    this.bucket = options.bucket;
    this.prefix = options.prefix?.replace(/\/+$/, "") || "";
    if (this.prefix) this.prefix += "/";
    this.now = options.now ?? Date.now;
    this.readOnly = options.readOnly === true;
    const ensureBucket = options.createBucket === true && !options.skipBucketEnsure && !this.readOnly;
    this.ready = initializeOnce(async () => {
      if (ensureBucket) await aws("prepare the S3 bucket", () => this.prepare());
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
    if (this.readOnly) throw new StorageError("read_only", "Cannot write to a read-only S3 object store.");
    const location = this.location(key);
    const metadata = normalizeMetadata(options.metadata);
    const signal = options.signal;
    signal?.throwIfAborted();
    const contentType = options.contentType ?? "application/octet-stream";
    const headers = Object.fromEntries(Object.entries(metadata).map(([name, value]) => [name, headerValue(value)]));
    const params = { ...location, ContentType: contentType, Metadata: headers, IfNoneMatch: options.ifAbsent ? "*" : undefined };
    await this.ready();
    signal?.throwIfAborted();
    try {
      return await aws("upload the S3 object", async () => {
        let size = 0;
        let etag: string | undefined;
        // Forward abortSignal into Upload's part requests (except AbortMultipartUploadCommand,
        // which must still run after abort to clean up orphan multipart uploads).
        const uploadClient = signal
          ? Object.assign(Object.create(this.client) as S3Client, {
            send: (command: Parameters<S3Client["send"]>[0], sendOptions?: Parameters<S3Client["send"]>[1]) => {
              if (command instanceof AbortMultipartUploadCommand) return this.client.send(command, sendOptions);
              return this.client.send(
                command,
                { ...sendOptions, abortSignal: signal } as Parameters<S3Client["send"]>[1],
              );
            },
          })
          : this.client;
        const runUpload = async (upload: Upload, onAbortExtra?: () => void) => {
          const onAbort = () => {
            try {
              onAbortExtra?.();
            } catch {
              // Ignore stream controller errors during abort.
            }
            void upload.abort();
          };
          if (signal) {
            if (signal.aborted) {
              onAbort();
              throw signal.reason;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }
          try {
            return await upload.done();
          } finally {
            signal?.removeEventListener("abort", onAbort);
          }
        };
        if (body instanceof Uint8Array) {
          size = body.byteLength;
          const input = { ...params, Body: body };
          const result = size > 5 * 1024 * 1024
            ? await runUpload(new Upload({ client: uploadClient, params: input }))
            : await this.client.send(new PutObjectCommand(input), signal ? { abortSignal: signal } : undefined);
          etag = result.ETag;
        } else {
          let streamController: TransformStreamDefaultController<Uint8Array> | undefined;
          const counted = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            start(controller) {
              streamController = controller;
            },
            transform(chunk, controller) {
              size += chunk.byteLength;
              controller.enqueue(chunk);
            },
          }));
          const upload = new Upload({
            client: uploadClient,
            partSize: 16 * 1024 * 1024,
            queueSize: 2,
            params: { ...params, Body: counted },
          });
          etag = (await runUpload(upload, () => streamController?.error(signal?.reason))).ETag;
        }
        if (!etag) throw new StorageError("aws_error", "S3 omitted the upload ETag.");
        return { key, etag, size, updatedAt: this.now(), contentType, metadata };
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw error;
    }
  }

  async get(key: string, options: ObjectGetOptions = {}): Promise<ObjectBody | null> {
    const location = this.location(key);
    const { range } = options;
    // An invalid range is refused before any request, so also for a missing object.
    if (range) resolveObjectRange(range, 0);
    await this.ready();
    return aws("download the S3 object", async () => {
      if (range) return this.getRange(key, range);
      const result = await nullable(this.client.send(new GetObjectCommand(location)));
      if (!result) return null;
      const body = result.Body!.transformToWebStream();
      return { ...info(key, result), body, bytes: () => readAll(body) };
    });
  }

  // S3 clamps an end past the object itself, so one request serves every range that holds bytes.
  // A start at or past the end (any range of an empty object) is answered with 416 and none of the
  // object's headers; a HEAD then describes the object. An overwrite between the two requests can
  // leave bytes in the range after all, and then the read is repeated. S3 sends no checksum of the
  // whole object with a part of it, so the SDK's response checksum validation covers whole reads only.
  private async getRange(key: string, range: ObjectRange): Promise<ObjectBody | null> {
    const location = this.location(key);
    const Range = `bytes=${range.start}-${range.end ?? ""}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      let result;
      try {
        result = await nullable(this.client.send(new GetObjectCommand({ ...location, Range })));
      } catch (error) {
        if (failure(error).$metadata?.httpStatusCode !== 416) throw error;
        const head = await nullable(this.client.send(new HeadObjectCommand(location)));
        if (!head) return null;
        const object = info(key, head);
        if (resolveObjectRange(range, object.size)) continue;
        return { ...object, ...emptyBody() };
      }
      if (!result) return null;
      const object = info(key, result);
      const body = result.Body!.transformToWebStream();
      // ContentLength counts the bytes of the range; the object's size is the total in `bytes 0-9/200`.
      const total = /^bytes \d+-\d+\/(\d+)$/.exec(result.ContentRange ?? "")?.[1];
      if (total !== undefined) return { ...object, size: Number(total), body, bytes: () => readAll(body) };
      // Without a content range this is the whole object: right only when all of it lies before the range.
      await body.cancel();
      if (object.size > range.start) throw new StorageError("aws_error", "The S3 endpoint ignored the requested range.");
      return { ...object, ...emptyBody() };
    }
    throw new StorageError("aws_error", "Could not download the S3 object: its size kept changing.");
  }

  async head(key: string) {
    const location = this.location(key);
    await this.ready();
    const result = await aws("read S3 object metadata", () => nullable(this.client.send(new HeadObjectCommand(location))));
    return result ? info(key, result) : null;
  }

  async delete(key: string) {
    if (this.readOnly) throw new StorageError("read_only", "Cannot delete from a read-only S3 object store.");
    const location = this.location(key);
    // Some S3-compatible servers acknowledge DELETE even when the key was missing.
    await this.ready();
    const customEndpoint = this.client.config.isCustomEndpoint || await this.client.config.serviceConfiguredEndpoint?.();
    if (customEndpoint && !await this.head(key)) return false;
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
    const page = await aws("list S3 objects", async () => {
      try {
        return await this.client.send(new ListObjectsV2Command({
          Bucket: this.bucket, Prefix: this.prefix + prefix, MaxKeys: limit, ContinuationToken: token,
        }));
      } catch (error) {
        if (token !== undefined && isInvalidContinuationToken(error)) {
          throw new StorageError("invalid_cursor", "The S3 listing cursor is invalid or expired.");
        }
        throw error;
      }
    });
    const items = (page.Contents ?? []).map(row => ({
      key: row.Key!.slice(this.prefix.length), size: row.Size!, etag: row.ETag!, updatedAt: row.LastModified!.getTime(),
    }));
    return { items, ...(page.NextContinuationToken && { cursor: encodeCursor(page.NextContinuationToken) }) };
  }

  async signedUrl(key: string, options: { method: "GET" | "PUT"; expiresInSeconds: number }) {
    if (this.readOnly && options.method === "PUT") {
      throw new StorageError("read_only", "Cannot sign a PUT URL on a read-only S3 object store.");
    }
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
    if (this.readOnly) {
      await aws("check the S3 bucket", () => this.client.send(new HeadBucketCommand({ Bucket: this.bucket })));
      return;
    }
    const key = `health/${crypto.randomUUID()}`;
    await this.put(key, new Uint8Array(), { ifAbsent: true });
    await this.delete(key);
  }

  async close() { if (this.owned) this.client.destroy(); }
}
