import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateSecretKey, SECRET_KEY_FILENAME } from "./secret-file.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "botyard-secret-file-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("loadOrCreateSecretKey", () => {
  it("creates missing directories and atomically writes a 32-byte hex key with mode 0600", () => {
    const base = makeTempDir();
    const nested = join(base, "nested", "data");

    const first = loadOrCreateSecretKey(nested);
    expect(first.created).toBe(true);
    expect(first.key).toMatch(/^[0-9a-f]{64}$/);
    expect(first.path).toBe(join(nested, SECRET_KEY_FILENAME));
    expect(readFileSync(first.path, "utf8")).toBe(`${first.key}\n`);
    expect(statSync(first.path).mode & 0o777).toBe(0o600);

    const second = loadOrCreateSecretKey(nested);
    expect(second).toEqual({ key: first.key, path: first.path, created: false });
  });

  it("reads and trims an existing secret key without overwriting it", () => {
    const dir = makeTempDir();
    const file = join(dir, SECRET_KEY_FILENAME);
    writeFileSync(file, "  custom-existing-secret-key-value  \n", { mode: 0o600 });

    const loaded = loadOrCreateSecretKey(dir);
    expect(loaded).toEqual({ key: "custom-existing-secret-key-value", path: file, created: false });
    expect(readFileSync(file, "utf8")).toBe("  custom-existing-secret-key-value  \n");
  });

  it("throws a clear error if an existing secret key file is empty or truncated", () => {
    const dir = makeTempDir();
    const file = join(dir, SECRET_KEY_FILENAME);
    writeFileSync(file, "   \n", { mode: 0o600 });

    expect(() => loadOrCreateSecretKey(dir)).toThrow(/secret key file .* is empty/i);

    writeFileSync(file, "too-short\n", { mode: 0o600 });
    expect(() => loadOrCreateSecretKey(dir)).toThrow(/invalid or truncated/i);
  });
});
