import { createHash, randomUUID } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { link, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  assertObjectKey, clampLimit, compareKeys, ConditionFailedError, decodeCursor, encodeCursor,
  normalizeMetadata, readAll, resolveObjectRange, StorageError, type ObjectBody, type ObjectGetOptions,
  type ObjectInfo, type ObjectListOptions, type ObjectPutOptions, type ObjectStore,
} from "@botyard/core";

const DIRECT_KEY_BYTES = 120;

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

  // Keys up to DIRECT_KEY_BYTES are stored as `k-<hex of key>.obj`: lowercase hex keeps names
  // case-insensitive-filesystem safe and sorts exactly like the key, so `list` filters and orders
  // by name and opens only the page it returns. Longer keys exceed NAME_MAX when encoded and use
  // `<sha256>.obj`, which `list` must open to learn the key. Earlier versions stored every key that
  // way; those files are still read, and replaced on the next put or delete of their key.
  private objectPaths(key: string): { primary: string; legacy?: string } {
    assertObjectKey(key);
    const hashed = this.inRoot(createHash("sha256").update(key).digest("hex") + ".obj");
    if (key.length > DIRECT_KEY_BYTES) return { primary: hashed };
    return { primary: this.inRoot("k-" + Buffer.from(key).toString("hex") + ".obj"), legacy: hashed };
  }

  private inRoot(name: string): string {
    const path = resolve(this.root, name);
    if (dirname(path) !== this.root) throw new StorageError("invalid_key", "The object key escapes the storage directory.");
    return path;
  }

  private async openKey(key: string): Promise<FileHandle | null> {
    const { primary, legacy } = this.objectPaths(key);
    return (await this.openObject(primary)) ?? (legacy ? this.openObject(legacy) : null);
  }

  private async unlinkIfPresent(path: string): Promise<boolean> {
    try {
      await unlink(path);
      return true;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      throw error;
    }
  }

  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options: ObjectPutOptions = {}): Promise<ObjectInfo> {
    const { primary: path, legacy } = this.objectPaths(key);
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
        // New code never creates legacy files, so one that is absent now stays absent.
        if (legacy && await this.headPath(legacy)) throw new ConditionFailedError();
        try {
          await link(temp, path);
        } catch (error) {
          if (hasCode(error, "EEXIST")) throw new ConditionFailedError();
          throw error;
        }
      } else {
        await rename(temp, path);
      }
      if (legacy) await this.unlinkIfPresent(legacy);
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

  async get(key: string, options: ObjectGetOptions = {}): Promise<ObjectBody | null> {
    assertObjectKey(key);
    const { range } = options;
    // An invalid range is refused whether or not the object exists.
    if (range) resolveObjectRange(range, 0);
    const file = await this.openKey(key);
    if (!file) return null;
    try {
      const info = await infoFrom(file);
      // The payload ends where the metadata begins, so the read is clamped to the payload here.
      const span = resolveObjectRange(range ?? { start: 0 }, info.size);
      if (!span) {
        await file.close();
        return { ...info, body: new ReadableStream({ start: c => c.close() }), bytes: async () => new Uint8Array() };
      }
      const stream = file.createReadStream(span);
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
    const file = await this.openKey(key);
    if (!file) return null;
    try {
      return await infoFrom(file);
    } finally {
      await file.close();
    }
  }

  async delete(key: string): Promise<boolean> {
    const { primary, legacy } = this.objectPaths(key);
    const removed = await this.unlinkIfPresent(primary);
    return (legacy ? await this.unlinkIfPresent(legacy) : false) || removed;
  }

  async list(prefix: string, options: ObjectListOptions = {}): Promise<{ items: ObjectInfo[]; cursor?: string }> {
    const limit = clampLimit(options.limit);
    const after = options.cursor ? decodeCursor(options.cursor) : undefined;
    const hexPrefix = Buffer.from(prefix).toString("hex");
    const wanted = (key: string) => key.startsWith(prefix) && (after === undefined || key > after);
    // The directory is flat, so reading names is linear in the object count; opening files is
    // limited to the returned page plus any long-key or legacy objects.
    const direct = new Map<string, string>();
    const hashed: string[] = [];
    for (const name of await readdir(this.root)) {
      const match = /^k-((?:[0-9a-f]{2})+)\.obj$/.exec(name);
      if (match) {
        if (!match[1]!.startsWith(hexPrefix)) continue;
        const key = Buffer.from(match[1]!, "hex").toString("latin1");
        if (wanted(key)) direct.set(key, name);
      } else if (/^[0-9a-f]{64}\.obj$/.test(name)) hashed.push(name);
    }
    const candidates: { key: string; name: string; info?: ObjectInfo }[] = [...direct].map(([key, name]) => ({ key, name }));
    for (const name of hashed) {
      const info = await this.headPath(resolve(this.root, name));
      // A legacy file with a newer direct twin is stale until its put finishes unlinking it.
      if (info && wanted(info.key) && !direct.has(info.key)) candidates.push({ key: info.key, name, info });
    }
    candidates.sort((a, b) => compareKeys(a.key, b.key));
    const items: ObjectInfo[] = [];
    for (const candidate of candidates) {
      if (items.length === limit) return { items, cursor: encodeCursor(items[limit - 1]!.key) };
      // Objects deleted since the directory was read are skipped.
      const info = candidate.info ?? await this.headPath(resolve(this.root, candidate.name));
      if (info) items.push(info);
    }
    return { items };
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
