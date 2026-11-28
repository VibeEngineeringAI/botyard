import type { ComputerBackup, ObjectListItem, ObjectStore } from "@botyard/core";
import { z } from "zod";

/** Where disks are backed up before an image update, and for how long they are kept. */
export interface UpdateBackups {
  store: ObjectStore;
  retentionMs: number;
}

export const DAY_MS = 86_400_000;
const root = "update-backups/";
export const backupPrefix = (computerId: string) => `${root}${computerId}/`;
/** The compressed disk image. */
export const backupKey = (computerId: string, backupId: string) => `${backupPrefix(computerId)}${backupId}.img`;
/** Written after the image is stored: a backup without one is incomplete and never listed or restored. */
export const manifestKey = (computerId: string, backupId: string) => `${backupPrefix(computerId)}${backupId}.json`;
export const allBackupsPrefix = root;
/** Ids come from `newId("bak")`. Anything else in a request names no backup. */
export const backupIdPattern = /^bak_[0-9A-Za-z]+$/;

/**
 * The backup bucket from BOTYARD_COMPUTER_BACKUP_S3_* variables, or undefined when no bucket is set.
 * It is separate from the server's own object store, which may be local disk. Any S3-compatible
 * store works (AWS S3, SeaweedFS, MinIO); without explicit keys the AWS SDK finds its own credentials.
 */
export async function updateBackupsFromEnv(env: Record<string, string | undefined>): Promise<UpdateBackups | undefined> {
  const bucket = env.BOTYARD_COMPUTER_BACKUP_S3_BUCKET;
  if (!bucket) return undefined;
  const rawDays = env.BOTYARD_COMPUTER_BACKUP_DAYS;
  const days = rawDays === undefined || rawDays === "" ? 7 : Number(rawDays);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("BOTYARD_COMPUTER_BACKUP_DAYS must be a whole number of days from 1 to 365.");
  const accessKeyId = env.BOTYARD_COMPUTER_BACKUP_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.BOTYARD_COMPUTER_BACKUP_S3_SECRET_ACCESS_KEY;
  if (!accessKeyId !== !secretAccessKey) {
    throw new Error("Set both BOTYARD_COMPUTER_BACKUP_S3_ACCESS_KEY_ID and BOTYARD_COMPUTER_BACKUP_S3_SECRET_ACCESS_KEY, or neither.");
  }
  let S3ObjectStore: typeof import("@botyard/storage-aws").S3ObjectStore;
  try {
    ({ S3ObjectStore } = await import("@botyard/storage-aws"));
  } catch (cause) {
    throw new Error("BOTYARD_COMPUTER_BACKUP_S3_BUCKET is set, but the @botyard/storage-aws package is not installed.", { cause });
  }
  const endpoint = env.BOTYARD_COMPUTER_BACKUP_S3_ENDPOINT || undefined;
  const store = new S3ObjectStore({
    bucket,
    prefix: env.BOTYARD_COMPUTER_BACKUP_S3_PREFIX,
    endpoint,
    // S3-compatible stores ignore the region but the SDK needs one.
    region: env.BOTYARD_COMPUTER_BACKUP_S3_REGION || env.AWS_REGION || (endpoint ? "us-east-1" : undefined),
    forcePathStyle: env.BOTYARD_COMPUTER_BACKUP_S3_FORCE_PATH_STYLE === "1",
    createBucket: env.BOTYARD_COMPUTER_BACKUP_S3_CREATE_BUCKET === "1",
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
  });
  return { store, retentionMs: days * DAY_MS };
}

/** What a backup's manifest records. The checksum is of the stored (compressed) bytes, known only once they are stored. */
export const BackupManifest = z.object({
  at: z.number().int().nonnegative(),
  image: z.string().max(500).optional(),
  bytes: z.number().int().nonnegative(),
  storedBytes: z.number().int().nonnegative(),
  storedSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BackupManifest = z.infer<typeof BackupManifest>;

/** Every object under `prefix`, across pages. */
export async function listAll(store: ObjectStore, prefix: string): Promise<ObjectListItem[]> {
  const items: ObjectListItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(prefix, { cursor, limit: 1000 });
    items.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return items;
}

/** When an object was stored. Listings carry no metadata on every backend, so this is the store's own time. */
export const takenAt = (info: ObjectListItem) => info.updatedAt;

/** The manifest of a backup, or undefined when it is missing or unreadable (an incomplete backup). */
export async function readManifest(store: ObjectStore, computerId: string, backupId: string): Promise<BackupManifest | undefined> {
  const saved = await store.get(manifestKey(computerId, backupId));
  if (!saved) return undefined;
  if (saved.size > 4096) {
    await saved.body.cancel();
    return undefined;
  }
  const text = await new Response(saved.body).text();
  try { return BackupManifest.parse(JSON.parse(text)); }
  catch { return undefined; }
}

/** The complete backups under a computer's prefix: those with both an image and a readable manifest. */
export async function listBackups(store: ObjectStore, computerId: string): Promise<ComputerBackup[]> {
  const keys = new Set((await listAll(store, backupPrefix(computerId))).map(item => item.key));
  const ids = [...keys].flatMap(key => {
    const name = key.slice(key.lastIndexOf("/") + 1);
    const id = name.endsWith(".json") ? name.slice(0, -5) : "";
    return backupIdPattern.test(id) && keys.has(backupKey(computerId, id)) ? [id] : [];
  });
  const backups: ComputerBackup[] = [];
  for (const id of ids) {
    const manifest = await readManifest(store, computerId, id);
    if (manifest) backups.push(toBackup(computerId, id, manifest));
  }
  return backups;
}

export function toBackup(computerId: string, id: string, manifest: BackupManifest): ComputerBackup {
  return {
    id, computerId, at: manifest.at, bytes: manifest.bytes, storedBytes: manifest.storedBytes,
    ...(manifest.image ? { image: manifest.image } : {}),
  };
}
