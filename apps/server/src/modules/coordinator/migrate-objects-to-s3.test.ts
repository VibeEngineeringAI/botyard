import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ComputerSpec, computerIdForBot, keys, MemoryObjectStore,
  type ObjectBody, type ObjectInfo, type ObjectPutOptions, type ObjectStore,
} from "@botyard/core";
import { FsObjectStore, readFsObjectTrailer, SqliteDocumentStore } from "@botyard/storage-local";
import { createTestApp } from "../../app.ts";
import { readDiskStamp } from "./disk-stamp.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";
import { inspectFsObjectDir, migrateObjects, readStamp } from "../../../../../scripts/migrate-objects-to-s3.ts";

const execFileAsync = promisify(execFile);
const migrateScript = resolve(import.meta.dirname, "../../../../../scripts/migrate-objects-to-s3.ts");

class LocalDiskMockProvider extends MockProvider {
  readonly usesLocalDisk = true;
}

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** Behaves like S3 where it matters here: its own quoted etags and a default content type. */
class FakeS3 implements ObjectStore {
  readonly inner = new MemoryObjectStore();
  puts = 0;
  private readonly corrupt?: (key: string, bytes: Uint8Array) => Uint8Array;
  constructor(corrupt?: (key: string, bytes: Uint8Array) => Uint8Array) { this.corrupt = corrupt; }
  private s3(info: ObjectInfo): ObjectInfo {
    return { ...info, etag: `"${createHash("md5").update(info.etag).digest("hex")}"`, contentType: info.contentType ?? "application/octet-stream" };
  }
  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, options: ObjectPutOptions = {}) {
    this.puts++;
    let bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
    if (this.corrupt) bytes = this.corrupt(key, bytes);
    return this.s3(await this.inner.put(key, bytes, options));
  }
  async get(key: string): Promise<ObjectBody | null> {
    const object = await this.inner.get(key);
    return object && { ...object, ...this.s3(object) };
  }
  async head(key: string) {
    const info = await this.inner.head(key);
    return info && this.s3(info);
  }
  delete(key: string) { return this.inner.delete(key); }
  list(prefix: string, options?: Parameters<ObjectStore["list"]>[1]) { return this.inner.list(prefix, options); }
  signedUrl() { return Promise.resolve(null); }
  ping() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
}

/** Every file under `dir` with its contents and mtime, to prove a run changed nothing. */
async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path] = `${sha(await readFile(path))}@${(await stat(path)).mtimeMs}`;
  }
  return out;
}

let dir: string;
let source: FsObjectStore;
let docs: SqliteDocumentStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "botyard-migrate-"));
  source = new FsObjectStore({ root: join(dir, "objects") });
  docs = new SqliteDocumentStore({ path: join(dir, "botyard.sqlite") });
});

afterEach(async () => {
  await docs.close();
  await rm(dir, { recursive: true, force: true });
});

const snapshotKey = (id: string) => `computers/${id}/disk-snap_${id}.img`;
const diskPath = (id: string) => join(dir, "computers", id, "data.img");

/** A computer with a saved snapshot and, unless `disk` is false, a local disk restored from it. */
async function computer(id: string, options: {
  dirtyLocal?: boolean; recordChecksum?: boolean; disk?: boolean;
  stamp?: "legacy-etag" | "etag-json" | "key" | "foreign" | "none"; modifiedAfterStamp?: boolean;
} = {}) {
  const payload = new TextEncoder().encode(`compressed disk of ${id}`);
  const key = snapshotKey(id);
  const info = await source.put(key, payload, { metadata: { encoding: "zstd" } });
  await docs.put(keys.workspace, keys.computer(id), {
    id, botId: id, state: "stopped", createdAt: 1, updatedAt: 1,
    ...(options.dirtyLocal ? { dirtyLocal: true, dirtyHostId: "host-a" } : { dirtyLocal: false }),
    lastSnapshot: { key, at: 1, bytes: 4096, storedBytes: payload.byteLength,
      ...(options.recordChecksum ? { sha256: sha(payload), storedSha256: sha(payload) } : {}) },
  });
  if (options.disk === false) return { key, payload, etag: info.etag };
  const image = diskPath(id);
  await mkdir(join(dir, "computers", id), { recursive: true });
  await writeFile(image, `disk image of ${id}`);
  const stamp = options.stamp ?? "legacy-etag";
  if (stamp === "legacy-etag") await writeFile(image + ".etag", info.etag);
  if (stamp === "etag-json") await writeFile(image + ".stamp", JSON.stringify({ etag: info.etag }));
  if (stamp === "key") await writeFile(image + ".stamp", JSON.stringify({ key }));
  if (stamp === "foreign") await writeFile(image + ".stamp", JSON.stringify({ key: `computers/${id}/disk-snap_older.img` }));
  // The disk was finished before its stamp was written, as the coordinator does, unless it changed since.
  const written = Date.now() / 1000;
  await utimes(image, written, options.modifiedAfterStamp ? written + 60 : written - 10);
  return { key, payload, etag: info.etag };
}

describe("migrateObjects", () => {
  it("copies payload, content type and metadata, never the FsObjectStore trailer", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    await source.put("attachments/a.png", png, { contentType: "image/png", metadata: { owner: "u1", "file-name": " spaced " } });
    await source.put("empty", new Uint8Array());
    const raw = (await readdir(join(dir, "objects"))).filter(name => name.endsWith(".obj"));
    const rawBytes = await Promise.all(raw.map(name => readFile(join(dir, "objects", name))));
    // The file on disk carries a trailer the payload must not.
    expect(Math.max(...rawBytes.map(b => b.byteLength))).toBeGreaterThan(png.byteLength + 20);

    const target = new FakeS3();
    const report = await migrateObjects({ source, target });
    expect(report.ok).toBe(true);
    expect(report.objects.map(o => [o.key, o.status])).toEqual([["attachments/a.png", "copied"], ["empty", "copied"]]);

    const copied = (await target.get("attachments/a.png"))!;
    const bytes = await copied.bytes();
    expect(Buffer.from(bytes).equals(Buffer.from(png))).toBe(true);
    expect(copied.size).toBe(png.byteLength);
    expect(copied.contentType).toBe("image/png");
    expect(copied.metadata).toEqual({ owner: "u1", "file-name": " spaced " });
    expect(report.objects[0]!.sha256).toBe(sha(png));
    const sourceEtag = (await source.head("attachments/a.png"))!.etag;
    expect(report.objects[0]!.sourceEtag).toBe(sourceEtag);
    expect(report.objects[0]!.targetEtag).toBe(copied.etag);
    expect(copied.etag).not.toBe(sourceEtag);
    expect((await (await target.get("empty"))!.bytes()).byteLength).toBe(0);
  });

  it("flags a target payload whose checksum differs and leaves that computer's disk alone", async () => {
    const { key } = await computer("cmp_a", { stamp: "legacy-etag" });
    const stampBefore = await readFile(diskPath("cmp_a") + ".etag", "utf8");
    const target = new FakeS3((_key, bytes) => {
      const copy = new Uint8Array(bytes);
      copy[0] = copy[0]! ^ 0xff;
      return copy;
    });
    const report = await migrateObjects({ source, target, docs, dataDir: dir });
    expect(report.ok).toBe(false);
    const object = report.objects.find(o => o.key === key)!;
    expect(object.status).toBe("mismatch");
    expect(object.detail).toMatch(/SHA-256/);
    const computerResult = report.computers.find(c => c.id === "cmp_a")!;
    expect(computerResult.status).toBe("error");
    expect(await readFile(diskPath("cmp_a") + ".etag", "utf8")).toBe(stampBefore);
    const record = await docs.get<{ lastSnapshot: { sha256?: string } }>(keys.workspace, keys.computer("cmp_a"));
    expect(record!.version).toBe(1);
    expect(record!.data.lastSnapshot.sha256).toBeUndefined();
  });

  it("re-points clean stamps to the new etag and preserves dirty local disks", async () => {
    const clean = await computer("cmp_clean", { stamp: "legacy-etag" });
    const cleanJson = await computer("cmp_clean_json", { stamp: "etag-json", recordChecksum: true });
    await computer("cmp_dirty", { dirtyLocal: true, stamp: "legacy-etag" });
    await computer("cmp_touched", { stamp: "etag-json", modifiedAfterStamp: true });
    await computer("cmp_foreign", { stamp: "foreign" });
    await computer("cmp_unstamped", { stamp: "none" });
    await computer("cmp_remote", { disk: false });
    const dirtyIds = ["cmp_dirty", "cmp_touched", "cmp_foreign", "cmp_unstamped"];
    const dirtyImages = Object.fromEntries(await Promise.all(dirtyIds.map(async id => [id, sha(await readFile(diskPath(id)))] as const)));

    const target = new FakeS3();
    const report = await migrateObjects({ source, target, docs, dataDir: dir });
    expect(report.ok).toBe(true);
    // No --host-id: the only host the database names (cmp_dirty's dirtyHostId) owns the dirty disks.
    expect(report).toMatchObject({ hostId: "host-a", hostIdSource: "inferred" });
    const status = Object.fromEntries(report.computers.map(c => [c.id, c.status]));
    expect(status).toEqual({
      cmp_clean: "stamp-updated", cmp_clean_json: "stamp-updated", cmp_dirty: "dirty-preserved", cmp_touched: "dirty-preserved",
      cmp_foreign: "foreign-stamp-preserved", cmp_unstamped: "unstamped-preserved", cmp_remote: "no-local-disk",
    });

    // The clean disk's stamp now names the snapshot by key and checksum, with the S3 etag.
    const newEtag = (await target.head(clean.key))!.etag;
    expect(newEtag).not.toBe(clean.etag);
    const stamp = JSON.parse(await readFile(diskPath("cmp_clean") + ".stamp", "utf8"));
    expect(stamp).toEqual({ key: clean.key, sha256: sha(clean.payload), etag: newEtag });
    await expect(stat(diskPath("cmp_clean") + ".etag")).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(diskPath("cmp_clean_json") + ".stamp", "utf8")))
      .toEqual({ key: cleanJson.key, sha256: sha(cleanJson.payload), etag: (await target.head(cleanJson.key))!.etag });
    // The record without a checksum gets the payload's, so boots no longer depend on the etag.
    const record = await docs.get<{ lastSnapshot: { sha256?: string; storedSha256?: string } }>(keys.workspace, keys.computer("cmp_clean"));
    expect(record!.data.lastSnapshot).toMatchObject({ sha256: sha(clean.payload), storedSha256: sha(clean.payload) });
    expect(report.computers.find(c => c.id === "cmp_clean")!.recordUpdated).toBe(true);

    // Disks that may hold newer writes keep every byte, have dirtyLocal + dirtyHostId persisted, and get an
    // unambiguous dirty stamp in place of the stale snapshot reference (the legacy .etag is gone).
    for (const id of dirtyIds) {
      expect(sha(await readFile(diskPath(id)))).toBe(dirtyImages[id]);
      expect(JSON.parse(await readFile(diskPath(id) + ".stamp", "utf8"))).toEqual({ dirty: true, hostId: "host-a" });
      await expect(stat(diskPath(id) + ".etag")).rejects.toMatchObject({ code: "ENOENT" });
      const rec = await docs.get<{ dirtyLocal?: boolean; dirtyHostId?: string }>(keys.workspace, keys.computer(id));
      expect(rec!.data).toMatchObject({ dirtyLocal: true, dirtyHostId: "host-a" });
    }
    const dirty = report.computers.find(c => c.id === "cmp_dirty")!;
    expect(dirty.stampBefore).toEqual({ etag: (await source.head(snapshotKey("cmp_dirty")))!.etag });
    expect(dirty.stampAfter).toEqual({ dirty: true, hostId: "host-a" });
    expect(dirty.detail).toMatch(/host-a/);
    expect(report.computers.find(c => c.id === "cmp_touched")!.detail).toMatch(/modified .* after its stamp/);

    // Running again is a no-op for stamps.
    const again = await migrateObjects({ source, target, docs, dataDir: dir, skipExisting: true });
    expect(again.ok).toBe(true);
    expect(again.objects.every(o => o.status === "skipped-existing")).toBe(true);
    expect(again.computers.find(c => c.id === "cmp_clean")!.status).toBe("stamp-current");
    for (const id of dirtyIds) {
      const result = again.computers.find(c => c.id === id)!;
      expect(result).toMatchObject({ status: "dirty-preserved", recordUpdated: false });
      expect(result.stampAfter).toBeUndefined();
    }
  });

  it("fails cutover for a dirty disk when no host id is verified, instead of guessing one", async () => {
    await computer("cmp_touched", { stamp: "legacy-etag", modifiedAfterStamp: true });
    await computer("cmp_clean", { stamp: "legacy-etag" });
    const before = await tree(join(dir, "computers", "cmp_touched"));
    const target = new FakeS3();
    const report = await migrateObjects({ source, target, docs, dataDir: dir });
    expect(report.ok).toBe(false);
    expect(report.hostIdSource).toBe("unresolved");
    expect(report.hostId).toBeUndefined();
    const touched = report.computers.find(c => c.id === "cmp_touched")!;
    expect(touched.status).toBe("error");
    expect(touched.detail).toMatch(/names no host/);
    expect(touched.detail).toMatch(/--host-id <the BOTYARD_HOST_ID the server runs with>/);
    // Nothing was marked for a guessed host: record, disk and legacy stamp are as they were.
    const rec = await docs.get<{ dirtyLocal?: boolean; dirtyHostId?: string }>(keys.workspace, keys.computer("cmp_touched"));
    expect(rec!.version).toBe(1);
    expect(rec!.data.dirtyLocal).toBe(false);
    expect(rec!.data.dirtyHostId).toBeUndefined();
    expect(await tree(join(dir, "computers", "cmp_touched"))).toEqual(before);
    // The clean disk is still re-pointed; only the unowned dirty disk blocks cutover.
    expect(report.computers.find(c => c.id === "cmp_clean")!.status).toBe("stamp-updated");

    // Several hosts named in the database are just as unverified.
    await docs.put(keys.workspace, "host#host-one", { session: "s1", at: 1 });
    await docs.put(keys.workspace, "host#host-two", { session: "s2", at: 1 });
    const ambiguous = await migrateObjects({ source, target, docs, dataDir: dir, skipExisting: true });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.computers.find(c => c.id === "cmp_touched")!.detail).toMatch(/several hosts \(host-one, host-two\)/);
    expect((await docs.get(keys.workspace, keys.computer("cmp_touched")))!.version).toBe(1);

    // A given host id that differs from the one the record already names is refused too.
    await computer("cmp_owned", { dirtyLocal: true, stamp: "legacy-etag" });
    const mismatch = await migrateObjects({ source, target, docs, dataDir: dir, skipExisting: true, hostId: "host-b" });
    expect(mismatch.ok).toBe(false);
    const owned = mismatch.computers.find(c => c.id === "cmp_owned")!;
    expect(owned.status).toBe("error");
    expect(owned.detail).toMatch(/record says host host-a .* not host-b/);
    expect(await readFile(diskPath("cmp_owned") + ".etag", "utf8")).toBe((await source.head(snapshotKey("cmp_owned")))!.etag);
  });

  it("infers the host id from the only host marker the database holds", async () => {
    await computer("cmp_touched", { stamp: "legacy-etag", modifiedAfterStamp: true });
    await docs.put(keys.workspace, "host#my-release-botyard", { session: "s1", at: 1 });
    const report = await migrateObjects({ source, target: new FakeS3(), docs, dataDir: dir });
    expect(report.ok).toBe(true);
    expect(report).toMatchObject({ hostId: "my-release-botyard", hostIdSource: "inferred" });
    expect((await docs.get<{ dirtyHostId?: string }>(keys.workspace, keys.computer("cmp_touched")))!.data)
      .toMatchObject({ dirtyLocal: true, dirtyHostId: "my-release-botyard" });
  });

  it("without the migration, a legacy etag stamp would no longer match the new store (the trap)", async () => {
    const { key, etag } = await computer("cmp_trap", { stamp: "legacy-etag" });
    const target = new FakeS3();
    await migrateObjects({ source, target, dataDir: dir });
    // No document store: stamps untouched, and the coordinator's etag comparison now fails.
    expect(await readFile(diskPath("cmp_trap") + ".etag", "utf8")).toBe(etag);
    expect((await target.head(key))!.etag).not.toBe(etag);
  });

  it("refuses a record whose checksum does not match the stored payload", async () => {
    const { key } = await computer("cmp_bad", { stamp: "key" });
    const doc = (await docs.get<Record<string, unknown>>(keys.workspace, keys.computer("cmp_bad")))!;
    await docs.put(keys.workspace, keys.computer("cmp_bad"), {
      ...doc.data, lastSnapshot: { key, at: 1, bytes: 4096, sha256: "0".repeat(64), storedSha256: "0".repeat(64) },
    });
    const stampBefore = await readFile(diskPath("cmp_bad") + ".stamp", "utf8");
    const report = await migrateObjects({ source, target: new FakeS3(), docs, dataDir: dir });
    expect(report.ok).toBe(false);
    expect(report.computers[0]).toMatchObject({ id: "cmp_bad", status: "error" });
    expect(await readFile(diskPath("cmp_bad") + ".stamp", "utf8")).toBe(stampBefore);
  });

  it("--dry-run reads only: no uploads, no record writes, no file changes", async () => {
    await computer("cmp_clean", { stamp: "legacy-etag" });
    await computer("cmp_dirty", { dirtyLocal: true });
    await source.put("attachments/b.txt", new TextEncoder().encode("b"), { contentType: "text/plain" });
    const target = new FakeS3();
    await target.inner.put("attachments/b.txt", new TextEncoder().encode("old"));
    const puts = target.puts;
    const before = await tree(dir);
    const versions = await Promise.all(["cmp_clean", "cmp_dirty"].map(async id => (await docs.get(keys.workspace, keys.computer(id)))!.version));

    const report = await migrateObjects({ source, target, docs, dataDir: dir, dryRun: true });
    expect(report.mode).toBe("dry-run");
    expect(report.ok).toBe(true);
    expect(target.puts).toBe(puts);
    expect((await target.list("")).items.map(i => i.key)).toEqual(["attachments/b.txt"]);
    expect(new TextDecoder().decode(await (await target.get("attachments/b.txt"))!.bytes())).toBe("old");
    expect(report.objects.every(o => o.status === "would-copy")).toBe(true);
    expect(report.objects.find(o => o.key === "attachments/b.txt")!.detail).toMatch(/would be replaced/);
    expect(Object.fromEntries(report.computers.map(c => [c.id, c.status]))).toEqual({ cmp_clean: "would-update-stamp", cmp_dirty: "dirty-preserved" });
    // SQLite may touch its -wal/-shm files on a read; the database rows are what must not change.
    const after = await tree(dir);
    const filesOnly = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).filter(([path]) => !/botyard\.sqlite/.test(path)));
    expect(filesOnly(after)).toEqual(filesOnly(before));
    expect(await Promise.all(["cmp_clean", "cmp_dirty"].map(async id => (await docs.get(keys.workspace, keys.computer(id)))!.version))).toEqual(versions);
  });

  it("--verify-only reports missing and differing objects without writing", async () => {
    await source.put("a", new TextEncoder().encode("a"), { metadata: { kind: "x" } });
    await source.put("b", new TextEncoder().encode("b"));
    await source.put("c", new TextEncoder().encode("c"));
    const target = new FakeS3();
    await migrateObjects({ source, target });
    await target.delete("b");
    await target.inner.put("c", new TextEncoder().encode("c"), { metadata: { kind: "changed" } });
    const puts = target.puts;
    const report = await migrateObjects({ source, target, verifyOnly: true });
    expect(target.puts).toBe(puts);
    expect(report.ok).toBe(false);
    expect(Object.fromEntries(report.objects.map(o => [o.key, o.status]))).toEqual({ a: "verified", b: "missing-in-target", c: "mismatch" });
    expect(report.objects.find(o => o.key === "c")!.detail).toMatch(/metadata/);
  });

  it("--skip-existing keeps matching objects and does not overwrite differing ones", async () => {
    await source.put("same", new TextEncoder().encode("same"));
    await source.put("different", new TextEncoder().encode("new"));
    await source.put("absent", new TextEncoder().encode("absent"));
    const target = new FakeS3();
    await target.inner.put("same", new TextEncoder().encode("same"));
    await target.inner.put("different", new TextEncoder().encode("old"));
    const report = await migrateObjects({ source, target, skipExisting: true });
    expect(Object.fromEntries(report.objects.map(o => [o.key, o.status]))).toEqual({ absent: "copied", different: "mismatch", same: "skipped-existing" });
    expect(target.puts).toBe(1);
    expect(new TextDecoder().decode(await (await target.get("different"))!.bytes())).toBe("old");
    expect(report.ok).toBe(false);
  });

  it("with an explicit non-default --host-id, persists dirtyLocal + dirtyHostId so local-only edits after a legacy .etag stamp survive first boot against S3", async () => {
    const botId = "bot_dirty_boot";
    const id = computerIdForBot(botId);
    // The server's BOTYARD_HOST_ID, e.g. from the Helm release name: not the old "botyard" fallback.
    const hostId = "my-release-botyard";
    await docs.put(keys.workspace, keys.bot(botId), {
      id: botId, name: "Dirty Bot", computer: ComputerSpec.parse({ enabled: true }),
    });
    const oldSnapshotBytes = new TextEncoder().encode(JSON.stringify([
      ["/home/user/note.txt", Buffer.from("from-old-snapshot").toString("base64")],
    ]));
    const key = snapshotKey(id);
    const sourceInfo = await source.put(key, oldSnapshotBytes);
    await docs.put(keys.workspace, keys.computer(id), {
      id, botId, name: "Dirty Bot-01", provider: "mock", state: "stopped", leases: [],
      distro: "debian", memoryMiB: 512, createdAt: 1, updatedAt: 1, dirtyLocal: false,
      lastSnapshot: { key, at: 1, bytes: oldSnapshotBytes.byteLength, storedBytes: oldSnapshotBytes.byteLength },
    });

    const image = diskPath(id);
    await mkdir(join(dir, "computers", id), { recursive: true });
    // Legacy .etag stamp matches the source FsObjectStore ETag, while data.img holds newer local edits.
    await writeFile(image + ".etag", sourceInfo.etag);
    const localEditedDisk = JSON.stringify([
      ["/home/user/note.txt", Buffer.from("local-only-edit-after-stamp").toString("base64")],
    ]);
    await writeFile(image, localEditedDisk);
    const nowSec = Date.now() / 1000;
    await utimes(image + ".etag", nowSec - 60, nowSec - 60);
    await utimes(image, nowSec, nowSec);

    // The CLI no longer guesses: without --host-id (or BOTYARD_HOST_ID) it refuses, with it the plan is clean.
    const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { BOTYARD_HOST_ID: _ignored, ...inherited } = process.env;
    const cliEnv = {
      ...inherited,
      BOTYARD_S3_BUCKET: "test-bucket",
      BOTYARD_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      BOTYARD_S3_FORCE_PATH_STYLE: "1",
      AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
    };
    try {
      const refused = await execFileAsync(process.execPath, [migrateScript, "--data-dir", dir, "--dry-run"], { env: cliEnv })
        .then(() => undefined, (error: { code?: number; stdout?: string }) => error);
      expect(refused?.code).toBe(1);
      expect(refused?.stdout).toMatch(/host id: unresolved/);
      expect(refused?.stdout).toMatch(/--host-id <the BOTYARD_HOST_ID the server runs with>/);
      expect(refused?.stdout).toMatch(/Result: FAILED/);
      const planned = await execFileAsync(process.execPath, [migrateScript, "--data-dir", dir, "--dry-run", "--host-id", hostId], { env: cliEnv });
      expect(planned.stdout).toMatch(/would mark dirtyLocal for host my-release-botyard/);
      expect(planned.stdout).toMatch(/Result: OK/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect((await docs.get<{ dirtyLocal?: boolean }>(keys.workspace, keys.computer(id)))!.data.dirtyLocal).toBe(false);

    const target = new FakeS3();
    const report = await migrateObjects({ source, target, docs, dataDir: dir, hostId });
    expect(report.ok).toBe(true);
    expect(report).toMatchObject({ hostId, hostIdSource: "given" });
    const comp = report.computers.find(c => c.id === id)!;
    expect(comp.status).toBe("dirty-preserved");
    expect(comp.recordUpdated).toBe(true);
    expect((await target.head(key))!.etag).not.toBe(sourceInfo.etag);
    expect((await docs.get<{ dirtyLocal?: boolean; dirtyHostId?: string }>(keys.workspace, keys.computer(id)))!.data)
      .toMatchObject({ dirtyLocal: true, dirtyHostId: hostId });
    // The stale legacy etag is replaced by a stamp that names the owner and no snapshot.
    expect(JSON.parse(await readFile(image + ".stamp", "utf8"))).toEqual({ dirty: true, hostId });
    await expect(stat(image + ".etag")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(image, "utf8")).toBe(localEditedDisk);

    // Boot a real Coordinator against FakeS3 (different ETag!): the local-only edit must survive intact.
    const app = await createTestApp({
      modules: [coordinatorModule(new LocalDiskMockProvider())],
      docs,
      objects: target,
      config: { dataDir: dir, hostId, env: { BOTYARD_COMPUTER_MIN_FREE_MIB: "0" } },
    });
    try {
      const coordinator = app.ctx.services.coordinator!;
      await coordinator.start(botId);
      const lease = await coordinator.acquire(botId, { holder: "cutover-test" });
      try {
        expect(new TextDecoder().decode(await lease.readFile("/home/user/note.txt"))).toBe("local-only-edit-after-stamp");
      } finally {
        await lease.release();
      }
      const events = await coordinator.events({ computerId: id });
      expect(events.some(e => e.type === "restored")).toBe(false);
    } finally {
      await app.close();
    }
  }, 45_000);

  it("flags dirty or legacy-stamped local disks as non-cutover-safe when --no-records is used", async () => {
    await computer("cmp_dirty_norec", { stamp: "legacy-etag", modifiedAfterStamp: true });
    const target = new FakeS3();
    const report = await migrateObjects({ source, target, dataDir: dir });
    expect(report.ok).toBe(false);
    const comp = report.computers.find(c => c.id === "cmp_dirty_norec")!;
    expect(comp.status).toBe("error");
    expect(comp.detail).toMatch(/--no-records/);
    expect(comp.detail).toMatch(/dirtyLocal/);
    expect(comp.detail).toMatch(/--host-id/);
  });

  it("readOnly / --dry-run / --verify-only leave expired SQLite rows, stale .tmp files, and S3 buckets untouched", async () => {
    const clean = await computer("cmp_ro", { stamp: "legacy-etag" });
    await docs.put("expired-pk", "expired-sk", { stale: true }, { expiresAt: 1 });
    await docs.close();

    const staleTmp = join(dir, "objects", "stale.tmp");
    await writeFile(staleTmp, "orphan-temp");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(staleTmp, twoHoursAgo, twoHoursAgo);

    const withoutWalSidecars = (t: Record<string, string>) =>
      Object.fromEntries(Object.entries(t).filter(([path]) => !/botyard\.sqlite-(wal|shm)$/.test(path)));
    const beforeTree = withoutWalSidecars(await tree(dir));
    const countExpired = () => {
      const raw = new DatabaseSync(join(dir, "botyard.sqlite"), { readOnly: true });
      try {
        return Number(raw.prepare("SELECT COUNT(*) AS n FROM documents WHERE pk = 'expired-pk'").get()?.n);
      } finally {
        raw.close();
      }
    };
    expect(countExpired()).toBe(1);

    // 1) In-process readOnly stores for dryRun and verifyOnly.
    const roSource = new FsObjectStore({ root: join(dir, "objects"), readOnly: true });
    const roDocs = new SqliteDocumentStore({ path: join(dir, "botyard.sqlite"), readOnly: true });
    const target = new FakeS3();
    await target.inner.put(clean.key, clean.payload, { metadata: { encoding: "zstd" } });
    try {
      const dry = await migrateObjects({ source: roSource, target, docs: roDocs, dataDir: dir, dryRun: true });
      expect(dry.ok).toBe(true);
      const verify = await migrateObjects({ source: roSource, target, docs: roDocs, dataDir: dir, verifyOnly: true });
      expect(verify.ok).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 40));
    } finally {
      await roSource.close();
      await roDocs.close();
    }
    expect(countExpired()).toBe(1);
    expect(await readFile(staleTmp, "utf8")).toBe("orphan-temp");
    expect(withoutWalSidecars(await tree(dir))).toEqual(beforeTree);

    // 2) CLI --dry-run, --verify-only, and --no-records against a local mock S3 HTTP server.
    const requests: { method: string; url: string }[] = [];
    const server = createServer((req, res) => {
      requests.push({ method: req.method ?? "", url: req.url ?? "" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/test-bucket/" + clean.key) {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(clean.payload.byteLength),
          "etag": '"s3-etag"',
          "last-modified": new Date(1000).toUTCString(),
          "x-amz-meta-encoding": "zstd",
        });
        res.end(clean.payload);
        return;
      }
      if (req.method === "HEAD" && url.pathname === "/test-bucket/" + clean.key) {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(clean.payload.byteLength),
          "etag": '"s3-etag"',
          "last-modified": new Date(1000).toUTCString(),
          "x-amz-meta-encoding": "zstd",
        });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const cliEnv = {
      ...process.env,
      BOTYARD_S3_BUCKET: "test-bucket",
      BOTYARD_S3_ENDPOINT: `http://127.0.0.1:${port}`,
      BOTYARD_S3_FORCE_PATH_STYLE: "1",
      BOTYARD_S3_CREATE_BUCKET: "1",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
    };
    try {
      await execFileAsync(process.execPath, [migrateScript, "--data-dir", dir, "--dry-run"], { env: cliEnv });
      await execFileAsync(process.execPath, [migrateScript, "--data-dir", dir, "--verify-only"], { env: cliEnv });
      // Zero mutating S3 requests (including no CreateBucket PUT despite BOTYARD_S3_CREATE_BUCKET=1).
      expect(requests.filter(r => !["GET", "HEAD"].includes(r.method))).toEqual([]);
      expect(countExpired()).toBe(1);
      expect(await readFile(staleTmp, "utf8")).toBe("orphan-temp");
      expect(withoutWalSidecars(await tree(dir))).toEqual(beforeTree);

      // CLI --no-records against a legacy-stamped / dirty local disk must exit non-zero.
      await expect(
        execFileAsync(process.execPath, [migrateScript, "--data-dir", dir, "--dry-run", "--no-records"], { env: cliEnv }),
      ).rejects.toMatchObject({ code: 1 });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      // Re-open docs so afterEach closes cleanly.
      docs = new SqliteDocumentStore({ path: join(dir, "botyard.sqlite"), readOnly: true });
    }
  }, 45_000);
});

describe("readFsObjectTrailer and migrate-objects-to-s3 canonical helpers", () => {
  it("reads canonical FsObjectStore trailers for direct and long-key objects and rejects corrupt files", async () => {
    const objectsDir = join(dir, "trailer-objects");
    const store = new FsObjectStore({ root: objectsDir, now: () => 1_700_000_000_000 });
    const directInfo = await store.put("snapshots/bot-1.img", new TextEncoder().encode("payload-bytes"), {
      contentType: "application/octet-stream",
      metadata: { encoding: "zstd", owner: "bot-1" },
    });
    const longKey = "snapshots/" + "x".repeat(200) + ".img";
    const longInfo = await store.put(longKey, new Uint8Array([1, 2, 3, 4]), {
      metadata: { kind: "long" },
    });
    await writeFile(join(objectsDir, "ignored.tmp"), "not an object");

    const trailers = await inspectFsObjectDir(objectsDir);
    const byKey = new Map(trailers.map((t) => [t.key, t]));
    expect(trailers).toHaveLength(2);
    expect(byKey.get("snapshots/bot-1.img")).toEqual({
      ...directInfo,
      payloadSize: directInfo.size,
    });
    expect(byKey.get(longKey)).toEqual({
      ...longInfo,
      payloadSize: longInfo.size,
    });

    const objFiles = (await readdir(objectsDir)).filter((name) => name.endsWith(".obj"));
    const directTrailer = await readFsObjectTrailer(join(objectsDir, objFiles.find((n) => n.startsWith("k-"))!));
    expect(directTrailer.key).toBe("snapshots/bot-1.img");
    expect(directTrailer.payloadSize).toBe(13);
    expect(directTrailer.etag).toBe(directInfo.etag);
    expect(directTrailer.metadata).toEqual({ encoding: "zstd", owner: "bot-1" });

    const truncated = join(dir, "truncated.obj");
    await writeFile(truncated, new Uint8Array([1, 2]));
    await expect(readFsObjectTrailer(truncated)).rejects.toThrow(/incomplete/i);

    const badLength = join(dir, "bad-length.obj");
    const buf = Buffer.alloc(8);
    buf.writeUInt32BE(999, 4);
    await writeFile(badLength, buf);
    await expect(readFsObjectTrailer(badLength)).rejects.toThrow(/invalid metadata length/i);
  });

  it("reuses canonical DiskStamp helpers for clean re-pointing, dirty preservation, and corrupt stamps", async () => {
    const subDir = join(dir, "canonical");
    await mkdir(subDir, { recursive: true });
    const localSource = new FsObjectStore({ root: join(subDir, "objects") });
    const target = new MemoryObjectStore();
    const localDocs = new SqliteDocumentStore({ path: join(subDir, "botyard.sqlite") });
    try {
      const cleanPayload = new TextEncoder().encode("clean-snapshot");
      const cleanKey = "computers/cmp_clean/disk-1.img";
      const cleanObj = await localSource.put(cleanKey, cleanPayload, { metadata: { encoding: "zstd" } });
      await localDocs.put(keys.workspace, keys.computer("cmp_clean"), {
        id: "cmp_clean", botId: "bot_clean", state: "stopped", createdAt: 1, updatedAt: 1, dirtyLocal: false,
        lastSnapshot: { key: cleanKey, at: 1, bytes: 4096, storedBytes: cleanPayload.byteLength },
      });

      const cleanDisk = join(subDir, "computers", "cmp_clean", "data.img");
      await mkdir(join(subDir, "computers", "cmp_clean"), { recursive: true });
      await writeFile(cleanDisk, "disk-bytes");
      await writeFile(cleanDisk + ".etag", cleanObj.etag);
      const nowSec = Date.now() / 1000;
      await utimes(cleanDisk, nowSec - 10, nowSec - 10);

      const dirtyPayload = new TextEncoder().encode("dirty-snapshot");
      const dirtyKey = "computers/cmp_dirty/disk-1.img";
      const dirtyObj = await localSource.put(dirtyKey, dirtyPayload, { metadata: { encoding: "zstd" } });
      await localDocs.put(keys.workspace, keys.computer("cmp_dirty"), {
        id: "cmp_dirty", botId: "bot_dirty", state: "stopped", createdAt: 1, updatedAt: 1, dirtyLocal: false,
        lastSnapshot: { key: dirtyKey, at: 1, bytes: 4096, storedBytes: dirtyPayload.byteLength },
      });

      const dirtyDisk = join(subDir, "computers", "cmp_dirty", "data.img");
      await mkdir(join(subDir, "computers", "cmp_dirty"), { recursive: true });
      await writeFile(dirtyDisk, "modified-disk-bytes");
      await writeFile(dirtyDisk + ".etag", dirtyObj.etag);
      await utimes(dirtyDisk, nowSec + 30, nowSec + 30);

      const report = await migrateObjects({ source: localSource, target, docs: localDocs, dataDir: subDir, hostId: "host-1" });
      expect(report.ok).toBe(true);
      expect(report.computers.find((c) => c.id === "cmp_clean")?.status).toBe("stamp-updated");
      expect(report.computers.find((c) => c.id === "cmp_dirty")?.status).toBe("dirty-preserved");

      const targetEtag = (await target.head(cleanKey))!.etag;
      expect(await readDiskStamp(cleanDisk)).toEqual({ key: cleanKey, sha256: sha(cleanPayload), etag: targetEtag });
      await expect(stat(cleanDisk + ".etag")).rejects.toMatchObject({ code: "ENOENT" });

      expect(await readDiskStamp(dirtyDisk)).toEqual({ dirty: true });
      expect((await readStamp(dirtyDisk))?.stamp).toEqual({ dirty: true, hostId: "host-1" });
      expect(JSON.parse(await readFile(dirtyDisk + ".stamp", "utf8"))).toEqual({ dirty: true, hostId: "host-1" });

      // Corrupt JSON stamp reads as {} just like readDiskStamp.
      const corruptDisk = join(subDir, "corrupt.img");
      await writeFile(corruptDisk + ".stamp", "{not-json");
      expect((await readStamp(corruptDisk))?.stamp).toEqual({});
    } finally {
      await localDocs.close();
    }
  });

  it("executes directly under Node without tsx for --help", async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [migrateScript, "--help"]);
    expect(stderr).toBe("");
    expect(stdout).toContain("Usage: node scripts/migrate-objects-to-s3.ts");
    expect(stdout).toContain("--data-dir");
    expect(stdout).toContain("--verify-only");
  });
});
