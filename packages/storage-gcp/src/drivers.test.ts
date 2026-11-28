import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import plugin from "./index.ts";
import { env } from "./drivers.ts";

describe("driver metadata", () => {
  it("is the list the plugin itself reports, with an entry for every driver", () => {
    expect(plugin.env).toBe(env);
    const drivers = [...Object.keys(plugin.documentStores ?? {}), ...Object.keys(plugin.objectStores ?? {})];
    expect(Object.keys(env).sort()).toEqual(drivers.sort());
  });

  it("imports nothing at runtime, so reading it never loads a storage SDK", async () => {
    const source = await readFile(new URL("./drivers.ts", import.meta.url), "utf8");
    expect(source.match(/^\s*import\s.*$/gm)?.filter((line) => !/^\s*import type\s/.test(line)) ?? []).toEqual([]);
    expect(source).not.toMatch(/\bimport\(/);
  });
});
