import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";
import { DEFAULT_ALPINE_VCPUS, parseAlpineVcpus } from "./unkernel.ts";

it("parses BOTYARD_ALPINE_VCPUS across 1..16 with default 4 and rejects out-of-range values", () => {
  expect(DEFAULT_ALPINE_VCPUS).toBe(4);
  expect(parseAlpineVcpus(undefined)).toBe(4);
  expect(parseAlpineVcpus("")).toBe(4);
  expect(parseAlpineVcpus("1")).toBe(1);
  expect(parseAlpineVcpus("4")).toBe(4);
  expect(parseAlpineVcpus("6")).toBe(6);
  expect(parseAlpineVcpus("16")).toBe(16);
  for (const bad of ["0", "17", "-1", "1.5", "abc"]) {
    expect(() => parseAlpineVcpus(bad)).toThrow(/1 to 16/);
  }
});

it.each([
  ["unkernel", "", false],
  ["unkernel", "4", false],
  ["unkernel", "6", false],
  ["mock", "invalid", false],
  ["unkernel", "invalid", true],
] as const)("starts %s with CPU setting %j and injected provider %s", async (kind, cpus, injected) => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-alpine-config-"));
  try {
    const app = await createTestApp({
      modules: [coordinatorModule(injected ? new MockProvider() : undefined)],
      config: { dataDir, env: { BOTYARD_COMPUTERS: kind, BOTYARD_ALPINE_VCPUS: cpus } },
    });
    try { expect(app.ctx.services.coordinator).toBeDefined(); }
    finally { await app.close(); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

it("fails startup when a required guest image has not been built", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-alpine-required-"));
  vi.stubEnv("UNKERNEL_CACHE_DIR", dataDir);
  try {
    await expect(createTestApp({
      modules: [coordinatorModule()],
      config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel", BOTYARD_REQUIRE_CHROMIUM: "1" } },
    })).rejects.toThrow("build-alpine-chromium.ts");
  } finally {
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  }
});
