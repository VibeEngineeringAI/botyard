// Real Chromium through the coordinator's CDP browser driver: boot, open a public site, screenshot,
// then (with memory saves on) idle-save, resume and do it again. A save closes the conversation's tabs
// but keeps the Chromium process, so the second open skips Chromium's start.
// Skipped unless BOTYARD_TEST_CHROMIUM=1. Needs the built Chromium image and outbound HTTPS.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec, MemoryDocumentStore, MemoryObjectStore, keys } from "@botyard/core";
import { afterEach, expect, it } from "vitest";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { requireChromiumImage } from "./alpine-image.ts";
import coordinator from "./index.ts";

const apps: BotyardApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const site = process.env.BOTYARD_E2E_URL ?? "https://example.com/";
const fence = { actor: "bot" as const, epoch: 0 };
const ms = (since: number) => Math.round(performance.now() - since);
const isJpeg = (bytes: Uint8Array | undefined) => !!bytes && bytes.length > 1000 && bytes[0] === 0xff && bytes[1] === 0xd8;

for (const saves of ["on", "off"] as const) {
  it.skipIf(process.env.BOTYARD_TEST_CHROMIUM !== "1")(`opens a site and screenshots it, memory saves ${saves}`, async () => {
    await requireChromiumImage();
    let now = Date.now();
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-browser-e2e-"));
    dirs.push(dataDir);
    const server = await createTestApp({
      modules: [coordinator],
      docs: new MemoryDocumentStore({ now: () => now }),
      objects: new MemoryObjectStore({ now: () => now }),
      now: () => now,
      config: { dataDir, env: {
        BOTYARD_COMPUTERS: "unkernel",
        BOTYARD_MEMORY_SAVES: saves,
        BOTYARD_ALPINE_VCPUS: process.env.BOTYARD_ALPINE_VCPUS ?? "1",
      } },
    });
    apps.push(server);
    const coord = server.ctx.services.coordinator!;
    await server.ctx.docs.put(keys.workspace, keys.bot("e2e"), {
      id: "e2e", name: "E2E", createdBy: "usr_owner",
      computer: ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 512, idleShutdownSeconds: 30, network: true }),
    });

    const t0 = performance.now();
    const lease = await coord.acquire("e2e", { holder: "e2e:1" });
    const bootMs = ms(t0);
    // BOTYARD_E2E_SPLIT=1 opens about:blank first, to separate Chromium's start from the page load.
    let startMs: number | undefined;
    if (process.env.BOTYARD_E2E_SPLIT === "1") {
      const ts = performance.now();
      await lease.browser!.act("conv", { kind: "open", url: "about:blank" }, fence);
      startMs = ms(ts);
    }
    const t1 = performance.now();
    const opened = await lease.browser!.act("conv", { kind: "open", url: site }, fence);
    const openMs = ms(t1);
    expect(opened.url).toContain(new URL(site).host);
    const t2 = performance.now();
    const shot = await lease.browser!.observe("conv", { screenshot: true, fence });
    const screenshotMs = ms(t2);
    expect(isJpeg(shot.screenshot)).toBe(true);
    const totalMs = ms(t0);
    const result: Record<string, unknown> = {
      saves, cpus: process.env.BOTYARD_ALPINE_VCPUS ?? "1", bootMs, ...(startMs === undefined ? {} : { startMs }), openMs, screenshotMs, totalMs,
      title: shot.title, jpegKiB: Math.round(shot.screenshot!.length / 1024),
    };
    const browserPid = async (l: typeof lease) =>
      // The lowest-numbered Chromium process with the pipe flag is the browser; skip the shell wrappers.
      (await l.exec("for p in $(pgrep -f remote-debugging-pipe); do case $(cat /proc/$p/comm) in chromium*) echo $p; break;; esac; done")).stdout.trim();
    const pidBefore = await browserPid(lease);
    expect(pidBefore).toMatch(/^\d+$/);
    await lease.release();

    if (saves === "on") {
      now += 35_000;
      const t3 = performance.now();
      await coord.tick!();
      result.saveMs = ms(t3);
      const t4 = performance.now();
      const resumed = await coord.acquire("e2e", { holder: "e2e:2" });
      result.resumeMs = ms(t4);
      expect((await coord.get(resumed.computerId))?.bootKind).toBe("resumed");
      if (process.env.BOTYARD_E2E_SPLIT === "1") {
        const ts = performance.now();
        await resumed.browser!.act("conv", { kind: "open", url: "about:blank" }, fence);
        result.startAfterResumeMs = ms(ts);
      }
      const t5 = performance.now();
      const reopened = await resumed.browser!.act("conv", { kind: "open", url: site }, fence);
      result.openAfterResumeMs = ms(t5);
      expect(reopened.url).toContain(new URL(site).host);
      const t6 = performance.now();
      const again = await resumed.browser!.observe("conv", { screenshot: true, fence });
      result.screenshotAfterResumeMs = ms(t6);
      result.resumeTotalMs = ms(t4);
      expect(isJpeg(again.screenshot)).toBe(true);
      // The browser survived the save rather than starting again.
      expect(await browserPid(resumed)).toBe(pidBefore);
      await resumed.release();
    }
    console.info("[browser-e2e]", result);
  }, 600_000);
}
