import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

it.each([
  ["unkernel", "", false],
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
