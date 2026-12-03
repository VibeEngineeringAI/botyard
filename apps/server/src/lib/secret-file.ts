import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";

export const SECRET_KEY_FILENAME = "secret-key";

export interface SecretKeyFileResult {
  key: string;
  path: string;
  created: boolean;
}

function validateKeyContent(raw: string, path: string): string {
  const key = raw.trim();
  if (!key) {
    throw new Error(`The secret key file at ${path} is empty. Remove it to generate a new key or set BOTYARD_SECRET_KEY.`);
  }
  if (key.length < 32 || /\s/.test(key)) {
    throw new Error(`The secret key file at ${path} is invalid or truncated. Restore your backup or set BOTYARD_SECRET_KEY.`);
  }
  return key;
}

/**
 * Loads or atomically creates a 32-byte hex secret key at `<dataDir>/secret-key`.
 * Writes the complete key to a private temporary file (`0o600`), flushes it, and
 * publishes it via `linkSync` so concurrent startups can never observe a partially
 * written or empty file and never overwrite an existing key.
 */
export function loadOrCreateSecretKey(dataDir: string): SecretKeyFileResult {
  const dir = resolve(dataDir);
  const path = join(dir, SECRET_KEY_FILENAME);
  mkdirSync(dir, { recursive: true });

  // Fast path: already exists and readable.
  try {
    const existing = validateKeyContent(readFileSync(path, "utf8"), path);
    return { key: existing, path, created: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const candidate = randomBytes(32).toString("hex");
  const tmpPath = join(dir, `.${SECRET_KEY_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, `${candidate}\n`, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(tmpPath, path);
      return { key: candidate, path, created: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        const existing = validateKeyContent(readFileSync(path, "utf8"), path);
        return { key: existing, path, created: false };
      }
      // Filesystems without hardlink support: fall back to exclusive create.
      if (code === "EPERM" || code === "ENOSYS" || code === "EXDEV" || code === "EOPNOTSUPP") {
        try {
          const directFd = openSync(path, "wx", 0o600);
          try {
            writeSync(directFd, `${candidate}\n`, 0, "utf8");
            fsyncSync(directFd);
          } finally {
            closeSync(directFd);
          }
          return { key: candidate, path, created: true };
        } catch (fallbackErr) {
          if ((fallbackErr as NodeJS.ErrnoException).code !== "EEXIST") throw fallbackErr;
          const existing = validateKeyContent(readFileSync(path, "utf8"), path);
          return { key: existing, path, created: false };
        }
      }
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on cleanup
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // already removed or never created
    }
  }
}
