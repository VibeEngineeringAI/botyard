import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { INTERNAL_NAMES, SETTINGS } from "./catalog.ts";
import { settingsReference } from "./reference.ts";

const root = resolve(import.meta.dirname, "../../../..");

it("lists every BOTYARD_ variable the source names, and no other", () => {
  const folders = ["apps/server/src", ...readdirSync(join(root, "packages")).map((name) => `packages/${name}/src`)];
  const named = new Set<string>();
  for (const folder of folders) {
    for (const file of readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || /\.test\.ts$|test-helpers|^setup\//.test(file)) continue;
      for (const [name] of readFileSync(join(root, folder, file), "utf8").matchAll(/BOTYARD_[A-Z0-9_]*[A-Z0-9](?![A-Z0-9_*])/g)) named.add(name);
    }
  }
  const known = new Set(SETTINGS.map((setting) => setting.name));
  expect(known.size).toBe(SETTINGS.length);
  expect([...named].filter((name) => !known.has(name) && !INTERNAL_NAMES.has(name) && !name.startsWith("BOTYARD_TEST_")).sort()).toEqual([]);
  expect([...known].filter((name) => !named.has(name)).sort()).toEqual([]);
});

it("matches docs/SETTINGS.md (regenerate with `pnpm botyard docs`)", () => {
  expect(readFileSync(join(root, "docs/SETTINGS.md"), "utf8")).toBe(settingsReference());
});
