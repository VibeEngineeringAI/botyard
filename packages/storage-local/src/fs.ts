import { createHash, randomUUID } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { link, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  assertObjectKey, clampLimit, compareKeys, ConditionFailedError, decodeCursor, encodeCursor,
  normalizeMetadata, readAll, StorageError, type ObjectBody, type ObjectInfo,
  type ObjectListOptions, type ObjectPutOptions, type ObjectStore,
} from "@botyard/core";

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

// An object is its payload followed by UTF-8 JSON and a four-byte big-endian JSON length.
// Readers open it once, so metadata and streamed bytes always come from the same inode.
async function readAt(file: FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error("The stored object is incomplete.");
    offset += bytesRead;
  }
  return buffer;
}

async function infoFrom(file: FileHandle): Promise<ObjectInfo> {
  const { size } = await file.stat();
  if (size < 4) throw new Error("The stored object is incomplete.");
  const length = (await readAt(file, 4, size - 4)).readUInt32BE();
  const start = size - 4 - length;
  if (start < 0) throw new Error("The stored object has an invalid metadata length.");
  const info: ObjectInfo = JSON.parse((await readAt(file, length, start)).toString("utf8"));
  if (info.size !== start) throw new Error("The stored object has an invalid payload length.");
  return info;
}

export class FsObjectStore implements ObjectStore {
  private readonly root: string;
  private readonly now: () => number;

  constructor(options: { root: string; now?: () => number }) {
    this.root = resolve(options.root);
    this.now = options.now ?? Date.now;
    mkdirSync(this.root, { recursive: true });
  }

  private objectPath(key: string): string {
    assertObjectKey(key);
    // A flat namespace supports both "a" and "a/b", including keys longer than NAME_MAX.
    const path = resolve(this.root, createHash("sha256").update(key).digest("hex") + ".obj");
    if (dirname(path) !== this.root) throw new StorageError("invalid_key", "The object key escapes the storage directory.");
    return path;
  }

  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options: ObjectPutOptions = {}): Promise<ObjectInfo> {
    const path = this.objectPath(key);
    const metadata = normalizeMetadata(options.metadata);
    const temp = resolve(this.root, randomUUID() + ".tmp");
    const file = await open(temp, "wx", 0o600);
    try {
      let info: ObjectInfo;
      try {
        await file.writeFile(body);
        info = { key, size: (await file.stat()).size, etag: randomUUID(), updatedAt: this.now(), metadata };
        if (options.contentType !== undefined) info.contentType = options.contentType;
        const json = Buffer.from(JSON.stringify(info));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(json.length);
        await file.writeFile(json);
        await file.writeFile(length);
      } finally {
        await file.close();
      }
      if (options.ifAbsent) {
        try {
          await link(temp, path);
        } catch (error) {
          if (hasCode(error, "EEXIST")) throw new ConditionFailedError();
          throw error;
        }
      } else {
        await rename(temp, path);
      }
      return info;
    } finally {
      try {
        await unlink(temp);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    }
  }

  private async openObject(path: string): Promise<FileHandle | null> {
    try {
      return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    }
  }

  async get(key: string): Promise<ObjectBody | null> {
    const file = await this.openObject(this.objectPath(key));
    if (!file) return null;
    try {
      const info = await infoFrom(file);
      if (!info.size) {
        await file.close();
        return { ...info, body: new ReadableStream({ start: c => c.close() }), bytes: async () => new Uint8Array() };
      }
      const stream = file.createReadStream({ start: 0, end: info.size - 1 });
      const body = Readable.toWeb(stream, {
        strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength },
      }) as ReadableStream<Uint8Array>;
      return { ...info, body, bytes: () => readAll(body) };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async headPath(path: string): Promise<ObjectInfo | null> {
    const file = await this.openObject(path);
    if (!file) return null;
    try {
      return await infoFrom(file);
    } finally {
      await file.close();
    }
  }

  async head(key: string): Promise<ObjectInfo | null> {
    return this.headPath(this.objectPath(key));
  }

  async delete(key: string): Promise<boolean> {
    try {
      await unlink(this.objectPath(key));
      return true;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      throw error;
    }
  }

  async list(prefix: string, options: ObjectListOptions = {}): Promise<{ items: ObjectInfo[]; cursor?: string }> {
    const limit = clampLimit(options.limit);
    const after = options.cursor ? decodeCursor(options.cursor) : undefined;
    const items: ObjectInfo[] = [];
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[0-9a-f]{64}\.obj$/.test(entry.name)) continue;
      const info = await this.headPath(resolve(this.root, entry.name));
      if (info && info.key.startsWith(prefix) && (after === undefined || info.key > after)) items.push(info);
    }
    items.sort((a, b) => compareKeys(a.key, b.key));
    if (items.length <= limit) return { items };
    return { items: items.slice(0, limit), cursor: encodeCursor(items[limit - 1]!.key) };
  }

  async signedUrl(key: string, _options: { method: "GET" | "PUT"; expiresInSeconds: number }): Promise<null> {
    assertObjectKey(key);
    return null;
  }

  async ping(): Promise<void> {
    const path = resolve(this.root, randomUUID() + ".tmp");
    const file = await open(path, "wx", 0o600);
    try {
      await file.close();
    } finally {
      await unlink(path);
    }
  }

  async close(): Promise<void> {}
}
