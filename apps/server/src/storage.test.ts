import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadDriverEnv, loadPlugin } from "./storage.ts";

describe("loadDriverEnv", () => {
  it("gives each storage package's own driver list", async () => {
    for (const name of ["@botyard/storage-local", "@botyard/storage-aws", "@botyard/storage-gcp", "@botyard/storage-azure"]) {
      // Read from the package's SDK-free entry point, not by loading the package whole.
      expect(import.meta.resolve(`${name}/drivers`)).toMatch(/\/src\/drivers\.ts$/);
      expect(await loadDriverEnv(name)).toBe((await loadPlugin(name)).env);
    }
  });

  it("loads a package without a drivers export whole, and answers undefined for a missing one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "botyard-driver-env-"));
    try {
      const file = join(dir, "plugin.mjs");
      await writeFile(file, `export default { objectStores: {}, env: { thing: [{ name: "THING_URL", required: true, description: "Where." }] } };\n`);
      expect(await loadDriverEnv(pathToFileURL(file).href)).toEqual({ thing: [{ name: "THING_URL", required: true, description: "Where." }] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(await loadDriverEnv("@botyard/storage-not-installed")).toBeUndefined();
  });
});
