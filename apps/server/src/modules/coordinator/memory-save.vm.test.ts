// Real unkernel Alpine VM tests for memory save, same-host & cross-host resume, and stale-disk fallback.
// Skipped unless BOTYARD_TEST_VM=1.
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComputerSpec, MemoryDocumentStore, MemoryObjectStore, keys } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { coordinatorModule } from "./index.ts";
import { packMemoryFile } from "./memory-save.ts";
import { UnkernelProvider } from "./unkernel.ts";

const apps: BotyardApp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const emptyNet = () => Promise.resolve({ allowRanges: [], allowHosts: [], selfAddresses: [] });

describe.skipIf(process.env.BOTYARD_TEST_VM !== "1")("real unkernel VM memory saves", () => {
  it("saves on idle, resumes in a fresh child process with a surviving guest process, and resumes cross-host from object storage", async () => {
    let now = Date.now();
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const dirA = await tempDir("botyard-vm-memsave-a-");
    const dirB = await tempDir("botyard-vm-memsave-b-");

    const serverA = await createTestApp({
      modules: [coordinatorModule(new UnkernelProvider(emptyNet, undefined, 1))],
      docs,
      objects,
      now: () => now,
      config: { dataDir: dirA, hostId: "vm-host-a", env: { BOTYARD_COMPUTERS: "unkernel", BOTYARD_ALPINE_VCPUS: "1" } },
    });
    apps.push(serverA);
    const coordA = serverA.ctx.services.coordinator!;

    await docs.put(keys.workspace, keys.bot("vm-bot"), {
      id: "vm-bot",
      name: "Alpine",
      computer: ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 512, idleShutdownSeconds: 30, network: false }),
      createdBy: "usr_owner",
    });

    // 1. Cold boot + start background process + write file.
    const tCold = performance.now();
    const lease1 = await coordA.acquire("vm-bot", { holder: "vm-test:1" });
    const coldMs = Math.round(performance.now() - tCold);
    const cid = lease1.computerId;
    await lease1.writeFile("/home/user/marker.txt", "before-suspend");
    const started = await lease1.exec("nohup sleep 300 </dev/null >/dev/null 2>&1 & echo $!");
    expect(started.exitCode).toBe(0);
    const bgPid = started.stdout.trim();
    expect(Number(bgPid)).toBeGreaterThan(1);
    await lease1.release();

    // 2. Idle timeout -> save memory + disk to object storage.
    now += 35_000;
    const tSave = performance.now();
    await coordA.tick!();
    const saveMs = Math.round(performance.now() - tSave);

    const storedPage = await objects.list(`computers/${cid}/`, { limit: 100 });
    const memObj = storedPage.items.find(i => i.key.includes("/mem-"));
    const diskObj = storedPage.items.find(i => i.key.includes("/disk-"));
    expect(memObj).toBeDefined();
    expect(diskObj).toBeDefined();

    // 3. Resume on the SAME host in a brand new kernel-child process.
    const tResumeLocal = performance.now();
    const lease2 = await coordA.acquire("vm-bot", { holder: "vm-test:2" });
    const resumeLocalMs = Math.round(performance.now() - tResumeLocal);
    const view2 = await coordA.get(cid);
    expect(view2?.bootKind).toBe("resumed");
    const aliveLocal = await lease2.exec(`kill -0 ${bgPid} && cat /home/user/marker.txt`);
    expect(aliveLocal.exitCode).toBe(0);
    expect(aliveLocal.stdout.trim()).toBe("before-suspend");
    await lease2.writeFile("/home/user/marker.txt", "before-cross-host");
    await lease2.release();

    // 4. Idle timeout again -> save memory + disk for cross-host resume.
    now += 35_000;
    await coordA.tick!();
    await serverA.close();
    apps.pop();

    // 5. Boot on a SECOND host with an empty dataDir (restores disk + memory from object storage).
    const serverB = await createTestApp({
      modules: [coordinatorModule(new UnkernelProvider(emptyNet, undefined, 1))],
      docs,
      objects,
      now: () => now,
      config: { dataDir: dirB, hostId: "vm-host-b", env: { BOTYARD_COMPUTERS: "unkernel", BOTYARD_ALPINE_VCPUS: "1" } },
    });
    apps.push(serverB);
    const coordB = serverB.ctx.services.coordinator!;

    const tResumeCross = performance.now();
    const lease3 = await coordB.acquire("vm-bot", { holder: "vm-test:3" });
    const resumeCrossMs = Math.round(performance.now() - tResumeCross);
    const view3 = await coordB.get(cid);
    expect(view3?.bootKind).toBe("resumed");
    const aliveCross = await lease3.exec(`kill -0 ${bgPid} && cat /home/user/marker.txt`);
    expect(aliveCross.exitCode).toBe(0);
    expect(aliveCross.stdout.trim()).toBe("before-cross-host");
    await lease3.release();
    await coordB.stop(cid, { snapshot: false });

    console.info("[memory-save.vm]", {
      coldMs,
      saveMs,
      resumeLocalMs,
      resumeCrossMs,
      memStoredMiB: Number((memObj!.size / (1024 * 1024)).toFixed(2)),
      diskStoredMiB: Number((diskObj!.size / (1024 * 1024)).toFixed(2)),
    });
  }, 120_000);

  it("falls back to a cold boot through UnkernelProvider when the disk was written after the memory save", async () => {
    const dir = await tempDir("botyard-vm-stale-");
    const disk = join(dir, "data.img");
    const memPath = join(dir, "mem.snap");
    const provider = new UnkernelProvider(emptyNet, undefined, 1);
    const spec = ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 512, network: false });
    const ac = new AbortController();

    // 1. Boot, start background process, save memory.
    const g1 = await provider.boot(spec, disk, ac.signal, { computerId: "cmp-stale" });
    await g1.writeFile("/home/user/state.txt", "v1");
    const bg = await g1.exec("nohup sleep 300 </dev/null >/dev/null 2>&1 & echo $!", {});
    const bgPid = bg.stdout.trim();
    const saved = await g1.saveMemory!(memPath);
    expect(saved.bytes).toBeGreaterThan(0);

    // 2. Boot the SAME disk WITHOUT restore and write to it (advancing .kwsnap generation).
    const g2 = await provider.boot(spec, disk, ac.signal, { computerId: "cmp-stale" });
    await g2.writeFile("/home/user/state.txt", "v2-after-save");
    await g2.stop();

    // 3. Attempt to resume with the now-stale memory save -> must fall back cleanly to normal boot!
    const g3 = await provider.boot(spec, disk, ac.signal, {
      computerId: "cmp-stale",
      restore: { path: memPath, diskUid: saved.diskUid, diskGen: saved.diskGen },
    });
    try {
      expect(g3.resumed).toBeFalsy();
      expect(g3.resumeFallbackReason).toBeTruthy();
      expect(g3.resumeFallbackReason).toMatch(/disk changed/i);
      const checkBg = await g3.exec(`kill -0 ${bgPid} 2>/dev/null && echo alive || echo gone`, {});
      expect(checkBg.stdout.trim()).toBe("gone");
      const content = new TextDecoder().decode(await g3.readFile("/home/user/state.txt"));
      expect(content).toBe("v2-after-save");
    } finally {
      await g3.stop();
    }
  }, 120_000);

  it("boots fresh from disk, with address randomisation on, when the memory was saved with it off", async () => {
    const dir = await tempDir("botyard-vm-aslr-");
    const disk = join(dir, "data.img");
    const memPath = join(dir, "mem.snap");
    const provider = new UnkernelProvider(emptyNet, undefined, 1);
    const spec = ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 512, network: false });
    const ac = new AbortController();
    const setting = "/proc/sys/kernel/randomize_va_space";

    // The state of every save made before guests booted with `aslr: true`.
    const g1 = await provider.boot(spec, disk, ac.signal, { computerId: "cmp-aslr" });
    await g1.writeFile("/home/user/state.txt", "kept");
    expect((await g1.exec(`echo 0 > ${setting}`, { user: "root" })).exitCode).toBe(0);
    const saved = await g1.saveMemory!(memPath);

    const g2 = await provider.boot(spec, disk, ac.signal, {
      computerId: "cmp-aslr",
      restore: { path: memPath, diskUid: saved.diskUid, diskGen: saved.diskGen },
    });
    try {
      expect((await g2.exec(`cat ${setting}`, {})).stdout.trim()).toBe("2");
      expect(g2.resumed).toBeFalsy();
      expect(g2.resumeFallbackReason).toMatch(/address randomisation/i);
      expect(new TextDecoder().decode(await g2.readFile("/home/user/state.txt"))).toBe("kept");
    } finally {
      await g2.stop();
    }
  }, 120_000);

  it("measures provider cold boot, memory save, zstd size, and fresh-process resume for 1 vCPU and 4 vCPUs", async () => {
    const results: Record<string, Record<string, number>> = {};
    for (const cpus of [1, 4] as const) {
      const dir = await tempDir(`botyard-vm-bench-${cpus}-`);
      const disk = join(dir, "data.img");
      const memPath = join(dir, "mem.snap");
      const provider = new UnkernelProvider(emptyNet, undefined, cpus);
      const spec = ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 512, network: false });
      const ac = new AbortController();

      const tCold = performance.now();
      const g1 = await provider.boot(spec, disk, ac.signal, { computerId: `bench-${cpus}` });
      await g1.exec("true", {});
      const coldMs = Math.round(performance.now() - tCold);

      const tSave = performance.now();
      const saved = await g1.saveMemory!(memPath);
      const saveMs = Math.round(performance.now() - tSave);

      const packed = packMemoryFile(memPath);
      let compressedBytes = 0;
      const reader = packed.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        compressedBytes += value.byteLength;
      }
      await packed.checksum;

      const tResume = performance.now();
      const g2 = await provider.boot(spec, disk, ac.signal, {
        computerId: `bench-${cpus}`,
        restore: { path: memPath, diskUid: saved.diskUid, diskGen: saved.diskGen },
      });
      await g2.exec("true", {});
      const resumeMs = Math.round(performance.now() - tResume);
      expect(g2.resumed).toBe(true);
      await g2.stop();

      const rawBytes = (await stat(memPath)).size;
      results[`${cpus}vcpu`] = {
        coldMs,
        saveMs,
        resumeMs,
        rawMiB: Number((rawBytes / (1024 * 1024)).toFixed(1)),
        zstdMiB: Number((compressedBytes / (1024 * 1024)).toFixed(1)),
      };
    }
    console.info("[memory-save.bench]", results);
  }, 180_000);

  it("keeps a pipe-bridged CDP session alive across save and fresh-process resume, resyncs partial/stale bytes, and serves large replies", async () => {
    const dir = await tempDir("botyard-vm-cdp-");
    const disk = join(dir, "data.img");
    const memPath = join(dir, "mem.snap");
    const provider = new UnkernelProvider(emptyNet, undefined, 1);
    const spec = ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 512, network: false });
    const ac = new AbortController();

    type Pipe = Awaited<ReturnType<NonNullable<Awaited<ReturnType<UnkernelProvider["boot"]>>["cdp"]>>>;
    const makeRpcClient = (pipe: Pipe) => {
      const rxChunks: Buffer[] = [];
      let rxBytes = 0;
      const frames: string[] = [];
      let waitResolve: ((frame: string) => void) | undefined;
      let closedReason: string | undefined;
      const unsubData = pipe.onData((chunk) => {
        const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        let start = 0;
        for (;;) {
          const nul = buf.indexOf(0, start);
          if (nul === -1) {
            if (start < buf.byteLength) {
              const tail = start === 0 ? buf : buf.subarray(start);
              rxChunks.push(tail);
              rxBytes += tail.byteLength;
            }
            break;
          }
          let frameBuf: Buffer;
          if (rxChunks.length === 0) {
            frameBuf = buf.subarray(start, nul);
          } else {
            if (nul > start) {
              const piece = buf.subarray(start, nul);
              rxChunks.push(piece);
              rxBytes += piece.byteLength;
            }
            frameBuf = Buffer.concat(rxChunks, rxBytes);
            rxChunks.length = 0;
            rxBytes = 0;
          }
          start = nul + 1;
          const text = frameBuf.toString("utf8");
          if (waitResolve) {
            const r = waitResolve;
            waitResolve = undefined;
            r(text);
          } else {
            frames.push(text);
          }
        }
      });
      const unsubClose = pipe.onClose((reason) => { closedReason = reason; });
      const nextFrame = (timeoutMs = 15_000) => new Promise<string>((resolve, reject) => {
        if (frames.length > 0) { resolve(frames.shift()!); return; }
        if (closedReason) { reject(new Error(`CDP closed: ${closedReason}`)); return; }
        const timer = setTimeout(() => { waitResolve = undefined; reject(new Error("CDP reply timed out.")); }, timeoutMs);
        waitResolve = (frame) => { clearTimeout(timer); resolve(frame); };
      });
      const call = async (payload: object) => {
        await pipe.write(new TextEncoder().encode(JSON.stringify(payload) + "\0"));
        const raw = await nextFrame();
        return JSON.parse(raw) as Record<string, unknown>;
      };
      return {
        call,
        nextFrame,
        dispose: () => { unsubData(); unsubClose(); },
      };
    };

    const g1 = await provider.boot(spec, disk, ac.signal, { computerId: "cmp-cdp" });
    // Install a fast stand-in chromium-headless-shell that speaks NUL-delimited JSON-RPC over fd 3/4,
    // echoes request ids, serves large (up to 2 MiB) replies, and can inject partial pre-resume bytes.
    const installScript = `
dd if=/dev/zero bs=4096 count=50 2>/dev/null | tr '\\0' 'A' > /tmp/cdp-pad-200k
dd if=/dev/zero bs=65536 count=16 2>/dev/null | tr '\\0' 'A' > /tmp/cdp-pad-1m
dd if=/dev/zero bs=65536 count=32 2>/dev/null | tr '\\0' 'A' > /tmp/cdp-pad-2m
cat > /usr/local/bin/chromium-headless-shell <<'EOF'
#!/bin/sh
pid=$$
while true; do
  req=$(dd bs=4096 count=1 <&3 2>/dev/null | tr '\\0' '\\n')
  [ -z "$req" ] && exit 0
  printf '%s\\n' "$req" | while IFS= read -r msg; do
    [ -z "$msg" ] && continue
    id=$(printf '%s' "$msg" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
    [ -z "$id" ] && id=0
    case "$msg" in
      *'"method":"Browser.getVersion"'*)
        printf '{"id":%s,"result":{"product":"FakeChrome/%s","pid":%s}}\\0' "$id" "$pid" "$pid" >&4
        ;;
      *'"method":"Test.reply200k"'*)
        printf '{"id":%s,"result":{"data":"' "$id" >&4
        cat /tmp/cdp-pad-200k >&4
        printf '"}}\\0' >&4
        ;;
      *'"method":"Test.reply1m"'*)
        printf '{"id":%s,"result":{"data":"' "$id" >&4
        cat /tmp/cdp-pad-1m >&4
        printf '"}}\\0' >&4
        ;;
      *'"method":"Test.reply2m"'*)
        printf '{"id":%s,"result":{"data":"' "$id" >&4
        cat /tmp/cdp-pad-2m >&4
        printf '"}}\\0' >&4
        ;;
      *'"method":"Test.injectPartial"'*)
        printf '{"id":%s,"result":{"injected":true}}\\0' "$id" >&4
        # Queue stale + unterminated partial bytes behind the reply so resume resync must discard them.
        printf 'stale_fragment"}\\0{"method":"Stale.event"}\\0{"partial_no_nul' >&4
        ;;
    esac
  done
done
EOF
chmod 755 /usr/local/bin/chromium-headless-shell
`;
    const install = await g1.exec(installScript, { user: "root" });
    expect(install.exitCode).toBe(0);

    const pipe1 = await g1.cdp!({ userDataDir: "/tmp/botyard-chromium" });
    expect(pipe1.reused).toBeFalsy();
    const client1 = makeRpcClient(pipe1);
    const reply1 = await client1.call({ id: 1, method: "Browser.getVersion" });
    const pidBefore = (reply1.result as { pid: number }).pid;
    expect(pidBefore).toBeGreaterThan(1);

    // Verify a 1 MiB reply works before suspend.
    const bigBefore = await client1.call({ id: 2, method: "Test.reply1m" });
    expect((bigBefore.result as { data: string }).data.length).toBe(1024 * 1024);

    // Inject partial/stale pre-resume bytes into the FIFO and immediately suspend (simulating an
    // unsolicited event cut mid-frame right before memory save).
    const injected = await client1.call({ id: 3, method: "Test.injectPartial" });
    expect((injected.result as { injected: boolean }).injected).toBe(true);
    client1.dispose();

    const saved = await g1.saveMemory!(memPath);
    expect(saved.cdpSessionId).toBeTruthy();
    expect(saved.cdpUserDataDir).toBe("/tmp/botyard-chromium");

    // Resume in a fresh kernel-child process and reattach the SAME guest Chromium over pipes.
    const g2 = await provider.boot(spec, disk, ac.signal, {
      computerId: "cmp-cdp",
      restore: {
        path: memPath,
        diskUid: saved.diskUid,
        diskGen: saved.diskGen,
        cdpSessionId: saved.cdpSessionId,
        cdpUserDataDir: saved.cdpUserDataDir,
      },
    });
    try {
      expect(g2.resumed).toBe(true);
      const pipe2 = await g2.cdp!({ userDataDir: "/tmp/botyard-chromium" });
      expect(pipe2.reused).toBe(true);
      const client2 = makeRpcClient(pipe2);
      // The very first frame received after resume MUST be our clean Browser.getVersion reply (no stale/partial bytes!).
      const reply2 = await client2.call({ id: 10, method: "Browser.getVersion" });
      expect(reply2.id).toBe(10);
      expect((reply2.result as { pid: number }).pid).toBe(pidBefore);

      // Verify a 1 MiB reply works cleanly after resume.
      const bigAfter = await client2.call({ id: 11, method: "Test.reply1m" });
      expect(bigAfter.id).toBe(11);
      expect((bigAfter.result as { data: string }).data.length).toBe(1024 * 1024);

      client2.dispose();
      await pipe2.close();
    } finally {
      await g2.stop();
    }
  }, 120_000);

  it("measures CDP throughput (200 KiB to 2 MiB, guest-to-host and host-to-guest) for BOTYARD_MEMORY_SAVES=off vs on (initial and post-resume)", async () => {
    const dir = await tempDir("botyard-vm-cdp-bench-");
    const disk = join(dir, "data.img");
    const memPath = join(dir, "mem.snap");
    const spec = ComputerSpec.parse({ distro: "alpine", memoryMiB: 1024, diskMiB: 512, network: false });
    const ac = new AbortController();

    const sizes = [
      { label: "200KiB", bytes: 200 * 1024, method: "Test.reply200k" },
      { label: "1MiB", bytes: 1024 * 1024, method: "Test.reply1m" },
      { label: "2MiB", bytes: 2 * 1024 * 1024, method: "Test.reply2m" },
    ] as const;

    const installBenchStandin = `
mkdir -p /usr/local/share/cdp-bench
dd if=/dev/zero bs=4096 count=50 2>/dev/null | tr '\\0' 'A' > /usr/local/share/cdp-bench/pad-200k
dd if=/dev/zero bs=65536 count=16 2>/dev/null | tr '\\0' 'A' > /usr/local/share/cdp-bench/pad-1m
dd if=/dev/zero bs=65536 count=32 2>/dev/null | tr '\\0' 'A' > /usr/local/share/cdp-bench/pad-2m
cat > /usr/local/bin/chromium-headless-shell <<'EOF'
#!/bin/sh
pid=$$
while true; do
  req=$(dd bs=4096 count=1 <&3 2>/dev/null | tr '\\0' '\\n')
  [ -z "$req" ] && exit 0
  id=$(printf '%s' "$req" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
  [ -z "$id" ] && id=0
  case "$req" in
    *'"method":"Browser.getVersion"'*)
      printf '{"id":%s,"result":{"product":"BenchChrome/%s","pid":%s}}\\0' "$id" "$pid" "$pid" >&4
      ;;
    *'"method":"Test.reply200k"'*)
      printf '{"id":%s,"result":{"data":"' "$id" >&4
      cat /usr/local/share/cdp-bench/pad-200k >&4
      printf '"}}\\0' >&4
      ;;
    *'"method":"Test.reply1m"'*)
      printf '{"id":%s,"result":{"data":"' "$id" >&4
      cat /usr/local/share/cdp-bench/pad-1m >&4
      printf '"}}\\0' >&4
      ;;
    *'"method":"Test.reply2m"'*)
      printf '{"id":%s,"result":{"data":"' "$id" >&4
      cat /usr/local/share/cdp-bench/pad-2m >&4
      printf '"}}\\0' >&4
      ;;
    *'"method":"Test.sink"'*)
      n=$(printf '%s' "$req" | sed -n 's/.*"bytes":\\([0-9]*\\).*/\\1/p')
      printf '{"id":%s,"result":{"ready":true}}\\0' "$id" >&4
      dd bs=65536 count="$n" iflag=count_bytes,fullblock <&3 >/dev/null 2>&1
      printf '{"id":%s,"result":{"received":%s}}\\0' "$id" "$n" >&4
      ;;
  esac
done
EOF
chmod 755 /usr/local/bin/chromium-headless-shell
`;

    type Pipe = Awaited<ReturnType<NonNullable<Awaited<ReturnType<UnkernelProvider["boot"]>>["cdp"]>>>;
    const benchmarkPipe = async (pipe: Pipe) => {
      let frameBytes = 0;
      let waitResolve: ((bytes: number) => void) | undefined;
      const queued: number[] = [];
      const unsub = pipe.onData((chunk) => {
        let start = 0;
        for (;;) {
          const nul = chunk.indexOf(0, start);
          if (nul === -1) {
            frameBytes += chunk.byteLength - start;
            break;
          }
          const total = frameBytes + (nul - start);
          frameBytes = 0;
          start = nul + 1;
          if (waitResolve) {
            const r = waitResolve;
            waitResolve = undefined;
            r(total);
          } else {
            queued.push(total);
          }
        }
      });
      const waitFrame = () => new Promise<number>((resolve, reject) => {
        if (queued.length > 0) { resolve(queued.shift()!); return; }
        const timer = setTimeout(() => reject(new Error("bench frame timed out")), 15_000);
        waitResolve = (n) => { clearTimeout(timer); resolve(n); };
      });
      const enc = new TextEncoder();
      let seq = 1;
      try {
        // Warmup round trip
        await pipe.write(enc.encode(JSON.stringify({ id: seq++, method: "Browser.getVersion" }) + "\0"));
        expect(await waitFrame()).toBeGreaterThan(10);

        const out: Record<string, { g2hMedianMs: number; h2gMedianMs: number }> = {};
        for (const s of sizes) {
          const g2h: number[] = [];
          for (let i = 0; i < 7; i++) {
            const t0 = performance.now();
            await pipe.write(enc.encode(JSON.stringify({ id: seq++, method: s.method }) + "\0"));
            const got = await waitFrame();
            expect(got).toBeGreaterThanOrEqual(s.bytes);
            g2h.push(performance.now() - t0);
          }
          const payload = new Uint8Array(s.bytes);
          payload.fill(66);
          const h2g: number[] = [];
          for (let i = 0; i < 7; i++) {
            await pipe.write(enc.encode(JSON.stringify({ id: seq++, method: "Test.sink", bytes: s.bytes }) + "\0"));
            await waitFrame(); // ready
            const t0 = performance.now();
            await pipe.write(payload);
            await waitFrame(); // received
            h2g.push(performance.now() - t0);
          }
          g2h.sort((a, b) => a - b);
          h2g.sort((a, b) => a - b);
          out[s.label] = {
            g2hMedianMs: Number(g2h[3]!.toFixed(2)),
            h2gMedianMs: Number(h2g[3]!.toFixed(2)),
          };
        }
        return out;
      } finally {
        unsub();
      }
    };

    // 1. Baseline: BOTYARD_MEMORY_SAVES=off (plain direct pipe)
    const providerOff = new UnkernelProvider(emptyNet, undefined, 1, false, { env: { BOTYARD_MEMORY_SAVES: "off" } });
    const gOff = await providerOff.boot(spec, disk, ac.signal, { computerId: "cmp-bench" });
    let offStats: Record<string, { g2hMedianMs: number; h2gMedianMs: number }>;
    try {
      const setup = await gOff.exec(installBenchStandin, { user: "root" });
      expect(setup.exitCode).toBe(0);
      const pOff = await gOff.cdp!({ userDataDir: "/tmp/botyard-chromium" });
      offStats = await benchmarkPipe(pOff);
      await pOff.close();
    } finally {
      await gOff.stop();
    }

    // 2. BOTYARD_MEMORY_SAVES=on (FIFO pipe bridge): initial + post-resume
    const providerOn = new UnkernelProvider(emptyNet, undefined, 1, false, { env: { BOTYARD_MEMORY_SAVES: "on" } });
    const gOn1 = await providerOn.boot(spec, disk, ac.signal, { computerId: "cmp-bench" });
    const pOn1 = await gOn1.cdp!({ userDataDir: "/tmp/botyard-chromium" });
    const onInitialStats = await benchmarkPipe(pOn1);

    const saved = await gOn1.saveMemory!(memPath);
    expect(saved.cdpSessionId).toBeTruthy();

    const gOn2 = await providerOn.boot(spec, disk, ac.signal, {
      computerId: "cmp-bench",
      restore: {
        path: memPath,
        diskUid: saved.diskUid,
        diskGen: saved.diskGen,
        cdpSessionId: saved.cdpSessionId,
        cdpUserDataDir: saved.cdpUserDataDir,
      },
    });
    let onResumedStats: Record<string, { g2hMedianMs: number; h2gMedianMs: number }>;
    try {
      expect(gOn2.resumed).toBe(true);
      const pOn2 = await gOn2.cdp!({ userDataDir: "/tmp/botyard-chromium" });
      expect(pOn2.reused).toBe(true);
      onResumedStats = await benchmarkPipe(pOn2);
      await pOn2.close();
    } finally {
      await gOn2.stop();
    }

    console.info("[cdp-throughput.bench]", {
      memorySavesOff: offStats,
      memorySavesOnInitial: onInitialStats,
      memorySavesOnResumed: onResumedStats,
    });

    // Verify large transfers stay fast (well within 50 ms screencast budget and near plain pipe speed).
    expect(onInitialStats["2MiB"]!.g2hMedianMs).toBeLessThan(Math.max(offStats["2MiB"]!.g2hMedianMs * 1.5, 25));
    expect(onResumedStats["2MiB"]!.g2hMedianMs).toBeLessThan(Math.max(offStats["2MiB"]!.g2hMedianMs * 1.5, 25));
    expect(onInitialStats["2MiB"]!.h2gMedianMs).toBeLessThan(Math.max(offStats["2MiB"]!.h2gMedianMs * 1.5, 25));
    expect(onResumedStats["2MiB"]!.h2gMedianMs).toBeLessThan(Math.max(offStats["2MiB"]!.h2gMedianMs * 1.5, 25));
  }, 180_000);
});
