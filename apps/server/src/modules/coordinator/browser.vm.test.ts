/**
 * Real-VM browser benchmark and end-to-end verification against unkernel + Alpine Chromium.
 * Skipped unless BOTYARD_VM_TESTS=1 is set. Uses an isolated disk in a temp directory.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BrowserDriver } from "./browser.ts";
import { UnkernelProvider } from "./unkernel.ts";

const runVm = process.env.BOTYARD_VM_TESTS === "1";

describe.skipIf(!runVm)("BrowserDriver real-VM verification (unkernel + Chromium CDP pipe)", () => {
  it("boots alpine-chromium, opens a data: page, clicks a button by AX ref, captures screenshot & screencast", async () => {
    const work = await mkdtemp(join(tmpdir(), "botyard-vm-browser-"));
    const disk = join(work, "data.img");
    const cpus = process.env.BOTYARD_ALPINE_VCPUS === "1" ? 1 : 2;
    const memoryMiB = Number(process.env.BOTYARD_VM_TEST_MEMORY_MIB ?? 1024);

    const provider = new UnkernelProvider(
      async () => ({ allowRanges: [], allowHosts: [], selfAddresses: [] }),
      undefined,
      cpus,
      false,
    );

    const t0 = performance.now();
    const guest = await provider.boot(
      { enabled: true, autoStart: false, memoryMiB, diskMiB: 2048, distro: "alpine", network: false },
      disk,
      AbortSignal.timeout(180_000),
      { computerId: "cmp_vm_test" },
    );
    const bootMs = Math.round(performance.now() - t0);

    try {
      const driver = new BrowserDriver({
        openPipe: (userDataDir, signal) => guest.cdp!({ userDataDir, signal }),
        memoryMiB,
        computerId: "cmp_vm_test",
      });

      const html = `<!doctype html><html><head><title>Botyard VM Test</title></head><body><h1>Ready</h1><button id="btn" onclick="document.getElementById('out').textContent='CLICKED_OK'">Click Me</button><div id="out">WAITING</div></body></html>`;
      // Serve the test fixture over loopback HTTP inside the guest (data: URLs are intentionally blocked by validateBrowserUrl).
      // The Alpine guest's BusyBox has no httpd. The script reads the request headers first: Chromium
      // resets a connection whose response arrives before it finished sending its request.
      await guest.writeFile("/tmp/serve-fixture", `#!/bin/sh
while IFS= read -r line && [ "$line" != "$(printf '\\r')" ]; do :; done
printf 'HTTP/1.0 200 OK\\r\\nContent-Length: ${Buffer.byteLength(html) + 1}\\r\\nContent-Type: text/html\\r\\nConnection: close\\r\\n\\r\\n'
cat <<'HTML'
${html}
HTML
`);
      expect((await guest.exec("chmod +x /tmp/serve-fixture", {})).exitCode).toBe(0);
      await guest.spawn!("busybox", ["nc", "-lk", "-s", "127.0.0.1", "-p", "18080", "-e", "/tmp/serve-fixture"]);
      const testUrl = "http://127.0.0.1:18080/index.html";

      const tOpen = performance.now();
      const opened = await driver.act("conv-vm", { kind: "open", url: testUrl }, { actor: "bot", epoch: 0 });
      const openMs = Math.round(performance.now() - tOpen);
      expect(opened.title).toBe("Botyard VM Test");

      const tAx = performance.now();
      const axObs = await driver.observe("conv-vm", { screenshot: false, fence: { actor: "bot", epoch: 0 } });
      const axMs = Math.round(performance.now() - tAx);
      expect(axObs.text).toContain("Click Me");
      const btnMatch = /\[(e\d+)\]\s+button\s+"Click Me"/.exec(axObs.text);
      expect(btnMatch).not.toBeNull();

      const tClick = performance.now();
      const afterClick = await driver.act("conv-vm", { kind: "click", ref: btnMatch![1]! }, { actor: "bot", epoch: 0 });
      const clickMs = Math.round(performance.now() - tClick);
      expect(afterClick.text).toContain("CLICKED_OK");

      const tShot = performance.now();
      const shotObs = await driver.observe("conv-vm", { screenshot: true, fence: { actor: "bot", epoch: 0 } });
      const shotMs = Math.round(performance.now() - tShot);
      expect(shotObs.screenshot?.byteLength).toBeGreaterThan(1000);

      // Measure screencast frame delivery.
      const streamAbort = new AbortController();
      const frameStream = await driver.frames("conv-vm", { signal: streamAbort.signal });
      const reader = frameStream.getReader();
      const firstFrame = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 10_000)),
      ]);
      streamAbort.abort();
      await reader.cancel().catch(() => {});

      const stats = await guest.stats?.();
      console.log("[browser.vm.test metrics]", JSON.stringify({
        memoryMiB,
        cpus,
        bootMs,
        openAndCdpReadyMs: openMs,
        axTreeMs: axMs,
        clickMs,
        screenshotMs: shotMs,
        screenshotBytes: shotObs.screenshot?.byteLength ?? 0,
        screencastReceived: !firstFrame.done && Boolean(firstFrame.value?.jpeg?.byteLength),
        rssMiB: stats?.rssMiB,
      }));

      await driver.close();
    } finally {
      await guest.stop().catch(() => guest.kill());
      await rm(work, { recursive: true, force: true });
    }
  }, 240_000);
});
