#!/usr/bin/env node
/**
 * WASM Unkernel vs x86 KVM Benchmark Harness for Botyard.
 *
 * Dependency-free ESM Node script comparing:
 *   - Boot latency (`bootMs`, tagged with `bootKind`: "cold-boot" | "existing-guest-systemd" | "unavailable")
 *   - Warm shell exec latency p50 / p95 over N commands (`execP50Ms`, `execP95Ms`)
 *   - Representative CPU or headless Chromium workload latency (`workloadMs`)
 *   - Memory footprint (`memoryMiB`, tagged with `memoryKind`: "host-rss" | "guest-used" | "unavailable")
 *   - Host RSS (`rssMiB`) and concurrent guests per 8 GiB RAM (`guestsPer8GiB`), populated ONLY when `memoryKind === "host-rss"`
 *
 * Usage:
 *   node scripts/bench-unkernel-vs-kvm.mjs --help
 *   node scripts/bench-unkernel-vs-kvm.mjs --dry-run --mode both --chromium
 *   node scripts/bench-unkernel-vs-kvm.mjs --mode both --iterations 20 --chromium --kvm-ssh ajs@host
 */

import { execFile, fork, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, hostname, platform, release, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");

const EIGHT_GIB_MIB = 8192;
const DEFAULT_ITERATIONS = 20;
const DEFAULT_UNKERNEL_DISTRO = "alpine";
const DEFAULT_UNKERNEL_MEMORY_MIB = 1024;
const DEFAULT_UNKERNEL_CPUS = 1;

// Deterministic POSIX awk prime-counting workload runnable identically in both
// Unkernel Alpine BusyBox and Debian/Ubuntu/Arch KVM guests (apples-to-apples;
// avoids matching Unkernel's lazy-installer `/usr/lib/kw/bin/node` shim).
const SYNTHETIC_CPU_EXPECTED = "3732";
const SYNTHETIC_CPU_BODY =
  "awk 'BEGIN{c=0; for(n=2;n<35000;n++){p=1; for(d=2;d*d<=n;d++){if(n%d==0){p=0;break}} c+=p} print c}'";
const SYNTHETIC_CPU_CMD = SYNTHETIC_CPU_BODY;

// Representative headless Chromium first-screenshot + DOM render benchmark.
const CHROMIUM_HTML = [
  "data:text/html,",
  encodeURIComponent(
    "<!doctype html><html><head><meta charset=utf-8><style>"
    + "body{font-family:sans-serif;margin:0;padding:24px;background:#0f172a;color:#e2e8f0}"
    + ".grid{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-top:16px}"
    + ".card{padding:12px;border-radius:8px;background:linear-gradient(135deg,#1e293b,#334155);box-shadow:0 2px 6px rgba(0,0,0,.3)}"
    + "</style></head><body><h1>Botyard Benchmark</h1><div id=root class=grid></div>"
    + "<script>const r=document.getElementById('root');for(let i=0;i<60;i++){const d=document.createElement('div');d.className='card';d.textContent='Item '+i+' '+(i*i);r.appendChild(d);}document.title='READY:'+r.children.length;</script>"
    + "</body></html>",
  ),
].join("");

const CHROMIUM_CMD = [
  "sh -lc '",
  "BIN=$(command -v chromium || command -v chromium-browser || command -v google-chrome || true); ",
  "if [ -z \"$BIN\" ]; then echo NO_CHROMIUM; exit 42; fi; ",
  "OUT=/tmp/botyard-bench-shot.png; rm -f \"$OUT\"; ",
  "\"$BIN\" --headless=new --disable-gpu --no-sandbox --disable-dev-shm-usage --window-size=1280,720 --screenshot=\"$OUT\" \"" + CHROMIUM_HTML + "\" >/dev/null 2>&1 ",
  "|| \"$BIN\" --headless --disable-gpu --no-sandbox --disable-dev-shm-usage --window-size=1280,720 --screenshot=\"$OUT\" \"" + CHROMIUM_HTML + "\" >/dev/null 2>&1; ",
  "test -s \"$OUT\" && wc -c < \"$OUT\" && rm -f \"$OUT\"'",
].join("");

// ---------------------------------------------------------------------------
// CLI Parsing
// ---------------------------------------------------------------------------

function printHelp() {
  const text = `
Botyard Benchmark Harness: WASM Unkernel vs x86 KVM

Usage:
  node scripts/bench-unkernel-vs-kvm.mjs [options]

Options:
  --mode <unkernel|kvm|both>   Target runtime(s) to benchmark (default: both)
  --iterations <n>             Number of warm shell exec iterations (default: ${DEFAULT_ITERATIONS})
  --json                       Print machine-readable JSON instead of Markdown table
  --chromium                   Run headless Chromium first-screenshot workload (falls back to CPU if absent)
  --dry-run                    Run deterministic self-test / simulated benchmark without booting VMs
  --dry-run-kvm-boot-kind <k>  Simulate KVM boot provenance: cold-boot|existing-guest-systemd|unavailable
  --dry-run-kvm-memory-kind <k> Simulate KVM memory provenance: host-rss|guest-used|unavailable

KVM Options:
  --kvm-ssh <user@host>        SSH target for KVM guest (e.g. ajs@127.0.0.1)
  --kvm-ssh-port <port>        SSH port for --kvm-ssh (default: 22)
  --kvm-ssh-key <path>         SSH identity file for --kvm-ssh
  --kvm-ssh-cmd <path>         Executable SSH wrapper script (e.g. ~/.local/share/botyard-shirudo-01/ssh)
  --kvm-cmd <command>          Local QEMU/KVM shell command to cold-boot a guest (used with --kvm-ssh*)
  --kvm-host-pid <pid>         Host QEMU PID to read exact host RSS (optional; auto-detected if --kvm-cmd)
  --kvm-qemu-name <name>       Host QEMU -name substring to locate RSS via ps (e.g. botyard-shirudo-01)
  --kvm-boot-timeout <ms>      Cold-boot SSH readiness timeout in ms (default: 90000)

Unkernel Options:
  --unkernel-distro <name>     Distro name for unkernel fetchDistro (default: ${DEFAULT_UNKERNEL_DISTRO})
  --unkernel-image <path>      Pre-built local Alpine/Chromium rootfs image path (optional)
  --unkernel-cpus <1|2>        Guest vCPU count (default: ${DEFAULT_UNKERNEL_CPUS})
  --unkernel-memory <MiB>      Guest RAM in MiB (default: ${DEFAULT_UNKERNEL_MEMORY_MIB})

General:
  -h, --help                   Show this help message

Examples:
  node scripts/bench-unkernel-vs-kvm.mjs --dry-run --mode both --iterations 10 --chromium
  node scripts/bench-unkernel-vs-kvm.mjs --dry-run --json
  node scripts/bench-unkernel-vs-kvm.mjs --mode unkernel --iterations 25 --chromium
  node scripts/bench-unkernel-vs-kvm.mjs --mode both --kvm-ssh-cmd ~/.local/share/botyard-shirudo-01/ssh --kvm-qemu-name botyard-shirudo-01
`.trim();
  console.log(text);
}

const VALID_BOOT_KINDS = ["cold-boot", "existing-guest-systemd", "unavailable"];
const VALID_MEMORY_KINDS = ["host-rss", "guest-used", "unavailable"];

function parseArgs(argv) {
  const opts = {
    mode: "both",
    iterations: DEFAULT_ITERATIONS,
    json: false,
    chromium: false,
    dryRun: false,
    dryRunKvmBootKind: undefined,
    dryRunKvmMemoryKind: undefined,
    kvmSsh: undefined,
    kvmSshPort: undefined,
    kvmSshKey: undefined,
    kvmSshCmd: undefined,
    kvmCmd: undefined,
    kvmHostPid: undefined,
    kvmQemuName: undefined,
    kvmBootTimeoutMs: 90_000,
    unkernelDistro: DEFAULT_UNKERNEL_DISTRO,
    unkernelImage: undefined,
    unkernelCpus: DEFAULT_UNKERNEL_CPUS,
    unkernelMemoryMiB: DEFAULT_UNKERNEL_MEMORY_MIB,
    help: false,
    internalUnkernelWorker: false,
  };

  const nextValue = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--mode":
        opts.mode = nextValue(i++, arg);
        if (!["unkernel", "kvm", "both"].includes(opts.mode)) {
          throw new Error(`Invalid --mode "${opts.mode}". Expected unkernel, kvm, or both.`);
        }
        break;
      case "--iterations": {
        const n = Number(nextValue(i++, arg));
        if (!Number.isInteger(n) || n < 1 || n > 10_000) {
          throw new Error("--iterations must be an integer between 1 and 10000.");
        }
        opts.iterations = n;
        break;
      }
      case "--json":
        opts.json = true;
        break;
      case "--chromium":
        opts.chromium = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--dry-run-kvm-boot-kind":
        opts.dryRunKvmBootKind = nextValue(i++, arg);
        if (!VALID_BOOT_KINDS.includes(opts.dryRunKvmBootKind)) {
          throw new Error(`Invalid --dry-run-kvm-boot-kind "${opts.dryRunKvmBootKind}". Expected ${VALID_BOOT_KINDS.join(", ")}.`);
        }
        break;
      case "--dry-run-kvm-memory-kind":
        opts.dryRunKvmMemoryKind = nextValue(i++, arg);
        if (!VALID_MEMORY_KINDS.includes(opts.dryRunKvmMemoryKind)) {
          throw new Error(`Invalid --dry-run-kvm-memory-kind "${opts.dryRunKvmMemoryKind}". Expected ${VALID_MEMORY_KINDS.join(", ")}.`);
        }
        break;
      case "--kvm-ssh":
        opts.kvmSsh = nextValue(i++, arg);
        break;
      case "--kvm-ssh-port": {
        const p = Number(nextValue(i++, arg));
        if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("Invalid --kvm-ssh-port.");
        opts.kvmSshPort = p;
        break;
      }
      case "--kvm-ssh-key":
        opts.kvmSshKey = nextValue(i++, arg);
        break;
      case "--kvm-ssh-cmd":
        opts.kvmSshCmd = nextValue(i++, arg);
        break;
      case "--kvm-cmd":
        opts.kvmCmd = nextValue(i++, arg);
        break;
      case "--kvm-host-pid": {
        const pid = Number(nextValue(i++, arg));
        if (!Number.isInteger(pid) || pid < 1) throw new Error("Invalid --kvm-host-pid.");
        opts.kvmHostPid = pid;
        break;
      }
      case "--kvm-qemu-name":
        opts.kvmQemuName = nextValue(i++, arg);
        break;
      case "--kvm-boot-timeout": {
        const ms = Number(nextValue(i++, arg));
        if (!Number.isInteger(ms) || ms < 1000) throw new Error("Invalid --kvm-boot-timeout.");
        opts.kvmBootTimeoutMs = ms;
        break;
      }
      case "--unkernel-distro":
        opts.unkernelDistro = nextValue(i++, arg);
        break;
      case "--unkernel-image":
        opts.unkernelImage = nextValue(i++, arg);
        break;
      case "--unkernel-cpus": {
        const c = Number(nextValue(i++, arg));
        if (c !== 1 && c !== 2) throw new Error("--unkernel-cpus must be 1 or 2.");
        opts.unkernelCpus = c;
        break;
      }
      case "--unkernel-memory": {
        const m = Number(nextValue(i++, arg));
        if (!Number.isInteger(m) || m < 128) throw new Error("--unkernel-memory must be >= 128 MiB.");
        opts.unkernelMemoryMiB = m;
        break;
      }
      case "--_unkernel-worker":
        opts.internalUnkernelWorker = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Statistics & Host RSS Helpers
// ---------------------------------------------------------------------------

function round1(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 10) / 10;
}

function percentile(samples, p) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round1(sorted[idx]);
}

function computeGuestsPer8GiB(memoryMiB, memoryKind) {
  if (memoryKind !== "host-rss") return null;
  if (!Number.isFinite(memoryMiB) || memoryMiB <= 0) return null;
  return Math.floor(EIGHT_GIB_MIB / memoryMiB);
}

async function readProcessRssMiB(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (m) return round1(Number(m[1]) / 1024);
    } catch {
      // fall through to ps
    }
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 5000 });
    const kb = Number(stdout.trim());
    if (Number.isFinite(kb) && kb > 0) return round1(kb / 1024);
  } catch {
    return null;
  }
  return null;
}

async function findQemuPidByName(nameSubstring) {
  if (!nameSubstring) return null;
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,args="], { timeout: 5000 });
    for (const line of stdout.split("\n")) {
      if (line.includes("qemu-system") && line.includes(nameSubstring)) {
        const pid = Number(line.trim().split(/\s+/)[0]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    }
  } catch {
    return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Dry-Run Simulator (verifies full pipeline without VM images or KVM host)
// ---------------------------------------------------------------------------

function makeDeterministicSamples(baseMs, jitterMs, count, seed) {
  let state = seed >>> 0;
  const nextRand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
  const out = [];
  for (let i = 0; i < count; i++) {
    const tailSpike = i === count - 1 ? jitterMs * 1.8 : 0;
    out.push(round1(baseMs + nextRand() * jitterMs + tailSpike));
  }
  return out;
}

async function runDryRunBenchmark(kind, opts) {
  const isUnkernel = kind === "unkernel";
  // Run a tiny real timer loop so dry-run actually exercises performance.now() and percentile math.
  const t0 = performance.now();
  await new Promise((r) => setTimeout(r, 15));
  const syntheticSelfCheckMs = round1(performance.now() - t0);

  const hasExistingSshOnly = !opts.kvmCmd && Boolean(opts.kvmSsh || opts.kvmSshCmd);
  const hasHostPidSource = Boolean(opts.kvmHostPid || opts.kvmQemuName || opts.kvmCmd);

  const bootKind = isUnkernel
    ? "cold-boot"
    : (opts.dryRunKvmBootKind ?? (hasExistingSshOnly ? "existing-guest-systemd" : "cold-boot"));
  const memoryKind = isUnkernel
    ? "host-rss"
    : (opts.dryRunKvmMemoryKind ?? (hasExistingSshOnly && !hasHostPidSource ? "guest-used" : "host-rss"));

  const bootMs = isUnkernel
    ? 1850.0
    : bootKind === "cold-boot"
      ? 4200.0
      : bootKind === "existing-guest-systemd"
        ? 3624.0
        : null;

  const samples = isUnkernel
    ? makeDeterministicSamples(18.5, 14.0, opts.iterations, 0x51a9c1)
    : makeDeterministicSamples(7.2, 5.5, opts.iterations, 0x9b3e27);
  const workloadType = opts.chromium ? "chromium-first-screenshot" : "cpu-synthetic";
  const workloadMs = opts.chromium
    ? (isUnkernel ? 6450.0 : 890.0)
    : (isUnkernel ? 1420.0 : 145.0);

  let memoryMiB = null;
  if (isUnkernel) {
    memoryMiB = opts.chromium ? 716.0 : 245.0;
  } else if (memoryKind === "host-rss") {
    memoryMiB = opts.chromium ? 1120.0 : 520.0;
  } else if (memoryKind === "guest-used") {
    memoryMiB = opts.chromium ? 780.0 : 466.0;
  }

  const rssMiB = memoryKind === "host-rss" ? memoryMiB : null;
  const guestUsedMemMiB = memoryKind === "guest-used" ? memoryMiB : null;

  const notes = [
    `Dry-run simulated metrics (harness self-check ${syntheticSelfCheckMs} ms)`,
    isUnkernel
      ? `Target config: ${opts.unkernelDistro}, ${opts.unkernelCpus} vCPU, ${opts.unkernelMemoryMiB} MiB RAM (aarch64-in-WASM)`
      : "Target config: x86_64 QEMU/KVM native host CPU",
  ];
  if (!isUnkernel && bootKind === "existing-guest-systemd") {
    notes.push("Simulated existing guest: bootMs reflects guest systemd-analyze (not end-to-end cold boot).");
  } else if (!isUnkernel && bootKind === "unavailable") {
    notes.push("Simulated existing guest: cold boot and systemd-analyze unavailable.");
  }
  if (!isUnkernel && memoryKind === "guest-used") {
    notes.push("Simulated guest-used memory only (not host QEMU RSS); rssMiB and guestsPer8GiB intentionally omitted.");
  } else if (!isUnkernel && memoryKind === "unavailable") {
    notes.push("Simulated memory telemetry unavailable; rssMiB and guestsPer8GiB intentionally omitted.");
  }

  return {
    runtime: kind,
    simulated: true,
    bootKind,
    bootMs,
    execIterations: opts.iterations,
    execP50Ms: percentile(samples, 50),
    execP95Ms: percentile(samples, 95),
    workloadType,
    workloadMs,
    memoryKind,
    memoryMiB,
    rssMiB,
    guestUsedMemMiB,
    guestsPer8GiB: computeGuestsPer8GiB(memoryMiB, memoryKind),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Live Unkernel Worker & Runner
// ---------------------------------------------------------------------------

async function resolveUnkernelNodeModule() {
  const candidates = [
    join(REPO_ROOT, "apps/server/package.json"),
    join(REPO_ROOT, "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      const entry = req.resolve("unkernel/node");
      return await import(pathToFileURL(entry).href);
    } catch {
      // try next candidate
    }
  }
  return await import("unkernel/node");
}

function detectUnkernelVersion() {
  const candidates = [
    join(REPO_ROOT, "apps/server/package.json"),
    join(REPO_ROOT, "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      const unkernelPkg = req.resolve("unkernel/package.json");
      const meta = JSON.parse(readFileSync(unkernelPkg, "utf8"));
      if (typeof meta?.version === "string") return meta.version;
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function runUnkernelWorkerMain() {
  const send = (msg) => {
    if (process.send) process.send(msg);
  };

  let kernel = null;
  try {
    const config = JSON.parse(process.env.BOTYARD_BENCH_CONFIG || "{}");
    const unkernel = await resolveUnkernelNodeModule();
    const { createKernel, fetchDistro } = unkernel;
    if (typeof createKernel !== "function") {
      throw new Error("Resolved unkernel/node does not export createKernel().");
    }

    const bootStart = performance.now();
    const distro = config.unkernelImage || await fetchDistro(config.unkernelDistro || DEFAULT_UNKERNEL_DISTRO);
    kernel = await createKernel({
      distro,
      cpus: config.unkernelCpus || 1,
      memoryMiB: config.unkernelMemoryMiB || DEFAULT_UNKERNEL_MEMORY_MIB,
    });

    // Verify first shell command ready.
    const probe = await kernel.exec("sh", ["-lc", "echo ready"]);
    if (!probe.stdout.includes("ready")) {
      throw new Error(`Unexpected first-shell output: ${probe.stdout}`);
    }
    const bootMs = round1(performance.now() - bootStart);

    // Warm exec latency over N shell commands.
    const execSamples = [];
    for (let i = 0; i < config.iterations; i++) {
      const t0 = performance.now();
      const res = await kernel.exec("sh", ["-lc", `echo ok-${i}`]);
      const dt = performance.now() - t0;
      if (res.exitCode !== 0 && res.code !== 0 && !String(res.stdout).includes(`ok-${i}`)) {
        throw new Error(`Warm exec iteration ${i} failed.`);
      }
      execSamples.push(dt);
    }

    // Representative workload (Chromium first screenshot or synthetic CPU fallback).
    let workloadType = config.chromium ? "chromium-first-screenshot" : "cpu-synthetic";
    let workloadNote = "";
    const wStart = performance.now();
    let workloadMs;
    if (config.chromium) {
      const res = await kernel.exec("sh", ["-lc", CHROMIUM_CMD]);
      const code = res.exitCode ?? res.code ?? 0;
      if (code === 42 || String(res.stdout).includes("NO_CHROMIUM")) {
        workloadType = "cpu-synthetic (chromium-missing-fallback)";
        workloadNote = "Chromium binary not found inside guest; fell back to synthetic CPU benchmark (awk primes < 35000).";
        const fallbackStart = performance.now();
        const fb = await kernel.exec("sh", ["-lc", SYNTHETIC_CPU_CMD]);
        const fbCode = fb.exitCode ?? fb.code ?? 0;
        if (fbCode !== 0 || String(fb.stdout).trim() !== SYNTHETIC_CPU_EXPECTED) {
          throw new Error(
            `Synthetic CPU fallback failed (exit ${fbCode}, stdout=${JSON.stringify(String(fb.stdout).trim())}, stderr=${JSON.stringify(String(fb.stderr || "").trim())})`,
          );
        }
        workloadMs = round1(performance.now() - fallbackStart);
      } else if (code !== 0) {
        throw new Error(`Chromium workload failed (exit ${code}): ${res.stderr || res.stdout}`);
      } else {
        workloadMs = round1(performance.now() - wStart);
        workloadNote = `Screenshot size: ${String(res.stdout).trim()} bytes`;
      }
    } else {
      const res = await kernel.exec("sh", ["-lc", SYNTHETIC_CPU_CMD]);
      const code = res.exitCode ?? res.code ?? 0;
      if (code !== 0 || String(res.stdout).trim() !== SYNTHETIC_CPU_EXPECTED) {
        throw new Error(
          `Synthetic CPU workload failed (exit ${code}, stdout=${JSON.stringify(String(res.stdout).trim())}, stderr=${JSON.stringify(String(res.stderr || "").trim())})`,
        );
      }
      workloadMs = round1(performance.now() - wStart);
      workloadNote = `Verified awk primes(<35000) output = ${String(res.stdout).trim()}`;
    }

    // Capture isolated host RSS of this guest worker process right after peak workload.
    const procRssMiB = await readProcessRssMiB(process.pid);
    const measuredRssMiB = procRssMiB ?? round1(process.memoryUsage().rss / (1024 * 1024));
    const hasHostRss = Number.isFinite(measuredRssMiB) && measuredRssMiB > 0;
    const memoryKind = hasHostRss ? "host-rss" : "unavailable";
    const memoryMiB = hasHostRss ? measuredRssMiB : null;
    const rssMiB = hasHostRss ? measuredRssMiB : null;

    // Clean guest poweroff.
    try {
      if (typeof kernel.write === "function") kernel.write("poweroff\n");
      if (typeof kernel.stop === "function") await kernel.stop();
      if (typeof kernel.close === "function") await kernel.close();
    } catch {
      // best effort shutdown
    }

    send({
      ok: true,
      result: {
        runtime: "unkernel",
        simulated: false,
        bootKind: "cold-boot",
        bootMs,
        execIterations: config.iterations,
        execP50Ms: percentile(execSamples, 50),
        execP95Ms: percentile(execSamples, 95),
        workloadType,
        workloadMs,
        memoryKind,
        memoryMiB,
        rssMiB,
        guestUsedMemMiB: null,
        guestsPer8GiB: computeGuestsPer8GiB(memoryMiB, memoryKind),
        notes: [
          `Distro: ${config.unkernelImage ? config.unkernelImage : config.unkernelDistro}, ${config.unkernelCpus} vCPU, ${config.unkernelMemoryMiB} MiB`,
          "Cold boot measured end-to-end from createKernel() to first shell command ready.",
          hasHostRss
            ? `Isolated worker process host RSS read from PID ${process.pid}.`
            : "Isolated worker process host RSS unavailable.",
          ...(workloadNote ? [workloadNote] : []),
        ],
      },
    });
    process.exit(0);
  } catch (error) {
    try {
      if (kernel && typeof kernel.close === "function") await kernel.close();
    } catch {
      // ignore cleanup errors
    }
    send({
      ok: false,
      error: error instanceof Error ? (error.stack || error.message) : String(error),
    });
    process.exit(1);
  }
}

async function runUnkernelBenchmark(opts) {
  if (opts.dryRun) return runDryRunBenchmark("unkernel", opts);

  return await new Promise((resolvePromise, rejectPromise) => {
    const execArgv = [...process.execArgv];
    if (
      typeof WebAssembly.Suspending !== "function" &&
      !execArgv.includes("--experimental-wasm-jspi")
    ) {
      execArgv.push("--experimental-wasm-jspi");
    }
    const child = fork(__filename, ["--_unkernel-worker"], {
      execArgv,
      env: {
        ...process.env,
        BOTYARD_BENCH_CONFIG: JSON.stringify({
          iterations: opts.iterations,
          chromium: opts.chromium,
          unkernelDistro: opts.unkernelDistro,
          unkernelImage: opts.unkernelImage,
          unkernelCpus: opts.unkernelCpus,
          unkernelMemoryMiB: opts.unkernelMemoryMiB,
        }),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    let settled = false;
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });

    child.on("message", (msg) => {
      if (settled) return;
      settled = true;
      if (msg && msg.ok) resolvePromise(msg.result);
      else rejectPromise(new Error(`Unkernel worker failed: ${msg?.error || "unknown error"}`));
    });

    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      rejectPromise(
        new Error(`Unkernel worker exited prematurely (code=${code}, signal=${signal}). ${stderr.trim()}`),
      );
    });
  });
}

// ---------------------------------------------------------------------------
// Live x86 KVM Runner (supports local --kvm-cmd cold boot OR --kvm-ssh / --kvm-ssh-cmd)
// ---------------------------------------------------------------------------

function buildSshInvocation(opts, remoteCmd, muxSocketPath) {
  if (opts.kvmSshCmd) {
    return { bin: opts.kvmSshCmd, args: [remoteCmd] };
  }
  const args = [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=8",
  ];
  if (muxSocketPath) {
    args.push("-o", "ControlMaster=auto", "-o", `ControlPath=${muxSocketPath}`, "-o", "ControlPersist=60");
  }
  if (opts.kvmSshPort) args.push("-p", String(opts.kvmSshPort));
  if (opts.kvmSshKey) args.push("-i", opts.kvmSshKey, "-o", "IdentitiesOnly=yes");
  args.push(opts.kvmSsh, remoteCmd);
  return { bin: "ssh", args };
}

async function execKvmCommand(opts, remoteCmd, muxSocketPath, timeoutMs = 120_000) {
  const { bin, args } = buildSshInvocation(opts, remoteCmd, muxSocketPath);
  const t0 = performance.now();
  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout, stderr, elapsedMs: performance.now() - t0 };
}

async function waitForKvmReady(opts, muxSocketPath, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const res = await execKvmCommand(opts, "echo ready", muxSocketPath, 5000);
      if (res.stdout.includes("ready")) return;
    } catch {
      // Guest still booting; retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`KVM guest did not become SSH-ready within ${timeoutMs} ms.`);
}

async function readGuestUsedMemMiB(opts, muxSocketPath) {
  try {
    const { stdout } = await execKvmCommand(
      opts,
      "awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{if(t>0) printf \"%.1f\", (t-a)/1024}' /proc/meminfo",
      muxSocketPath,
      10_000,
    );
    const val = Number(stdout.trim());
    return Number.isFinite(val) && val > 0 ? round1(val) : null;
  } catch {
    return null;
  }
}

async function readGuestSystemdBootMs(opts, muxSocketPath) {
  try {
    const { stdout } = await execKvmCommand(
      opts,
      "systemd-analyze 2>/dev/null | head -n 1 || true",
      muxSocketPath,
      10_000,
    );
    // Example: "Startup finished in 1.214s (kernel) + 2.410s (userspace) = 3.624s"
    const m = stdout.match(/=\s*(?:(\d+)min\s+)?([\d.]+)(ms|s)/);
    if (!m) return null;
    const mins = m[1] ? Number(m[1]) * 60_000 : 0;
    const val = Number(m[2]);
    return round1(mins + (m[3] === "s" ? val * 1000 : val));
  } catch {
    return null;
  }
}

async function runKvmBenchmark(opts) {
  if (opts.dryRun) return runDryRunBenchmark("kvm", opts);

  if (!opts.kvmSsh && !opts.kvmSshCmd) {
    throw new Error(
      "KVM mode requires --kvm-ssh <user@host> or --kvm-ssh-cmd <script> (optionally paired with --kvm-cmd <qemu-cmd>). Or pass --dry-run.",
    );
  }

  const tmpDir = await mkdtemp(join(tmpdir(), "botyard-kvm-bench-"));
  const muxSocketPath = opts.kvmSshCmd ? null : join(tmpDir, "ssh-mux.sock");
  let qemuChild = null;
  const notes = [];

  try {
    let bootMs = null;
    let bootKind = "unavailable";

    if (opts.kvmCmd) {
      const bootStart = performance.now();
      qemuChild = spawn("sh", ["-lc", opts.kvmCmd], {
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
      });
      await waitForKvmReady(opts, muxSocketPath, opts.kvmBootTimeoutMs);
      bootMs = round1(performance.now() - bootStart);
      bootKind = "cold-boot";
      notes.push("Cold boot measured end-to-end from --kvm-cmd launch to first SSH shell command.");
    } else {
      // Existing KVM guest: establish SSH mux once and record guest systemd-analyze separately
      // with explicit provenance (never presented as an apples-to-apples cold boot comparison).
      await execKvmCommand(opts, "echo ready", muxSocketPath, 15_000);
      bootMs = await readGuestSystemdBootMs(opts, muxSocketPath);
      if (bootMs !== null) {
        bootKind = "existing-guest-systemd";
        notes.push(
          "Guest already running; bootMs read from guest `systemd-analyze` (kernel+userspace, not end-to-end cold boot). Pass --kvm-cmd for cold boot.",
        );
      } else {
        bootKind = "unavailable";
        notes.push("Guest already running and `systemd-analyze` unavailable; pass --kvm-cmd to measure cold boot time.");
      }
    }

    // Warm exec latency over N shell commands.
    const execSamples = [];
    for (let i = 0; i < opts.iterations; i++) {
      const res = await execKvmCommand(opts, `echo ok-${i}`, muxSocketPath, 30_000);
      if (!res.stdout.includes(`ok-${i}`)) {
        throw new Error(`KVM exec iteration ${i} failed.`);
      }
      execSamples.push(res.elapsedMs);
    }

    // Representative workload (Chromium first screenshot or synthetic CPU fallback).
    let workloadType = opts.chromium ? "chromium-first-screenshot" : "cpu-synthetic";
    let workloadMs;
    if (opts.chromium) {
      try {
        const res = await execKvmCommand(opts, CHROMIUM_CMD, muxSocketPath, 180_000);
        workloadMs = round1(res.elapsedMs);
        notes.push(`Screenshot size: ${res.stdout.trim()} bytes`);
      } catch (err) {
        const msg = String(err?.stdout || "") + String(err?.message || "");
        if (err?.code === 42 || msg.includes("NO_CHROMIUM")) {
          workloadType = "cpu-synthetic (chromium-missing-fallback)";
          notes.push("Chromium binary not found inside KVM guest; fell back to synthetic CPU benchmark (awk primes < 35000).");
          const fallback = await execKvmCommand(opts, SYNTHETIC_CPU_CMD, muxSocketPath, 180_000);
          if (String(fallback.stdout).trim() !== SYNTHETIC_CPU_EXPECTED) {
            throw new Error(`KVM synthetic CPU fallback returned unexpected stdout: ${JSON.stringify(fallback.stdout.trim())}`);
          }
          workloadMs = round1(fallback.elapsedMs);
        } else {
          throw err;
        }
      }
    } else {
      const res = await execKvmCommand(opts, SYNTHETIC_CPU_CMD, muxSocketPath, 180_000);
      if (String(res.stdout).trim() !== SYNTHETIC_CPU_EXPECTED) {
        throw new Error(`KVM synthetic CPU workload returned unexpected stdout: ${JSON.stringify(res.stdout.trim())}`);
      }
      workloadMs = round1(res.elapsedMs);
      notes.push(`Verified awk primes(<35000) output = ${String(res.stdout).trim()}`);
    }

    // Measure host QEMU RSS (exact host PID -> --kvm-qemu-name lookup -> launched child PID).
    // Never substitute guest-used memory as host RSS or divide 8 GiB by guest-used memory.
    let hostPid = opts.kvmHostPid || null;
    if (!hostPid && opts.kvmQemuName) {
      hostPid = await findQemuPidByName(opts.kvmQemuName);
    }
    if (!hostPid && qemuChild?.pid) {
      hostPid = qemuChild.pid;
    }
    const hostRssMiB = hostPid ? await readProcessRssMiB(hostPid) : null;

    let memoryKind = "unavailable";
    let memoryMiB = null;
    let rssMiB = null;
    let guestUsedMemMiB = null;

    if (hostRssMiB !== null) {
      memoryKind = "host-rss";
      memoryMiB = hostRssMiB;
      rssMiB = hostRssMiB;
      notes.push(`Host QEMU RSS read from PID ${hostPid}.`);
    } else {
      const guestMemMiB = await readGuestUsedMemMiB(opts, muxSocketPath);
      if (guestMemMiB !== null) {
        memoryKind = "guest-used";
        memoryMiB = guestMemMiB;
        guestUsedMemMiB = guestMemMiB;
        notes.push(
          "Host QEMU PID unavailable locally; recorded guest-used memory (MemTotal - MemAvailable), NOT host RSS. rssMiB and guestsPer8GiB omitted; pass --kvm-host-pid or --kvm-qemu-name for host RSS.",
        );
      } else {
        notes.push("Host QEMU RSS and guest memory telemetry unavailable.");
      }
    }

    return {
      runtime: "kvm",
      simulated: false,
      bootKind,
      bootMs,
      execIterations: opts.iterations,
      execP50Ms: percentile(execSamples, 50),
      execP95Ms: percentile(execSamples, 95),
      workloadType,
      workloadMs,
      memoryKind,
      memoryMiB,
      rssMiB,
      guestUsedMemMiB,
      guestsPer8GiB: computeGuestsPer8GiB(memoryMiB, memoryKind),
      notes,
    };
  } finally {
    if (muxSocketPath && opts.kvmSsh) {
      try {
        await execFileAsync("ssh", ["-S", muxSocketPath, "-O", "exit", opts.kvmSsh], { timeout: 3000 });
      } catch {
        // ignore mux close errors
      }
    }
    if (qemuChild?.pid) {
      try {
        process.kill(-qemuChild.pid, "SIGTERM");
      } catch {
        try {
          qemuChild.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    }
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Output Formatting (Markdown Comparison Table + JSON)
// ---------------------------------------------------------------------------

function fmtNum(val, suffix = "") {
  if (val === null || val === undefined) return "n/a";
  return `${val}${suffix}`;
}

function bootKindLabel(kind) {
  switch (kind) {
    case "cold-boot":
      return "cold boot to shell";
    case "existing-guest-systemd":
      return "existing guest systemd-analyze";
    case "unavailable":
      return "unavailable";
    default:
      return String(kind);
  }
}

function memoryKindLabel(kind) {
  switch (kind) {
    case "host-rss":
      return "host RSS";
    case "guest-used":
      return "guest-used RAM";
    case "unavailable":
      return "unavailable";
    default:
      return String(kind);
  }
}

function fmtMetricWithKind(val, suffix, kind) {
  if (val === null || val === undefined) return `n/a (\`${kind}\`)`;
  return `${val}${suffix} (\`${kind}\`)`;
}

function fmtGuestsPer8GiB(r) {
  if (r.memoryKind !== "host-rss") return "n/a (requires host-rss)";
  return fmtNum(r.guestsPer8GiB);
}

function fmtDelta(a, b, unitWord = "faster", lowerIsBetter = true) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === 0 || b === 0) return "n/a";
  const ratio = a / b;
  if (lowerIsBetter) {
    if (ratio >= 1) return `KVM ${ratio.toFixed(2)}x ${unitWord}`;
    return `Unkernel ${(1 / ratio).toFixed(2)}x ${unitWord}`;
  }
  if (ratio >= 1) return `Unkernel ${ratio.toFixed(2)}x ${unitWord}`;
  return `KVM ${(1 / ratio).toFixed(2)}x ${unitWord}`;
}

function fmtProvenanceDelta(a, aKind, b, bKind, unitWord, lowerIsBetter, requiredKind = null) {
  if (aKind !== bKind) return "n/a (different metric)";
  if (aKind === "unavailable") return "n/a";
  if (requiredKind && aKind !== requiredKind) return `n/a (requires ${requiredKind})`;
  return fmtDelta(a, b, unitWord, lowerIsBetter);
}

function buildComparison(results) {
  const u = results.find((r) => r.runtime === "unkernel");
  const k = results.find((r) => r.runtime === "kvm");
  if (!u || !k) return null;

  const bootComparable = u.bootKind === k.bootKind && u.bootKind !== "unavailable";
  const workloadComparable = u.workloadType === k.workloadType;
  const memoryComparable = u.memoryKind === k.memoryKind && u.memoryKind !== "unavailable";
  const densityComparable = u.memoryKind === "host-rss" && k.memoryKind === "host-rss";

  return {
    boot: {
      comparable: bootComparable,
      unkernelKind: u.bootKind,
      kvmKind: k.bootKind,
      summary: fmtProvenanceDelta(u.bootMs, u.bootKind, k.bootMs, k.bootKind, "faster", true),
    },
    execP50: {
      comparable: true,
      summary: fmtDelta(u.execP50Ms, k.execP50Ms, "faster", true),
    },
    execP95: {
      comparable: true,
      summary: fmtDelta(u.execP95Ms, k.execP95Ms, "faster", true),
    },
    workload: {
      comparable: workloadComparable,
      unkernelType: u.workloadType,
      kvmType: k.workloadType,
      summary: workloadComparable
        ? fmtDelta(u.workloadMs, k.workloadMs, "faster", true)
        : "n/a (different metric)",
    },
    memory: {
      comparable: memoryComparable,
      unkernelKind: u.memoryKind,
      kvmKind: k.memoryKind,
      summary: fmtProvenanceDelta(u.memoryMiB, u.memoryKind, k.memoryMiB, k.memoryKind, "lower", true),
    },
    guestsPer8GiB: {
      comparable: densityComparable,
      unkernelKind: u.memoryKind,
      kvmKind: k.memoryKind,
      summary: fmtProvenanceDelta(
        u.guestsPer8GiB,
        u.memoryKind,
        k.guestsPer8GiB,
        k.memoryKind,
        "higher",
        false,
        "host-rss",
      ),
    },
  };
}

function renderMarkdown(report) {
  const u = report.results.find((r) => r.runtime === "unkernel");
  const k = report.results.find((r) => r.runtime === "kvm");
  const cmp = report.comparison ?? buildComparison(report.results);
  const lines = [];

  lines.push("# Botyard Runtime Benchmark: WASM Unkernel vs x86 KVM");
  lines.push("");
  lines.push(
    `- **Timestamp**: ${report.timestamp}`,
  );
  lines.push(
    `- **Host**: ${report.host.hostname} (${report.host.platform}/${report.host.arch}, kernel \`${report.host.kernel}\`, ${report.host.cpuModel || "unknown CPU"}, ${report.host.cpus} CPUs, ${report.host.totalMemGiB} GiB RAM, Node ${report.host.node})`,
  );
  lines.push(
    `- **Capabilities**: \`/dev/kvm\`=${report.host.kvmDevice ? "present" : "absent"}${report.host.unkernelVersion ? ` | \`unkernel\`=\`${report.host.unkernelVersion}\`` : ""}`,
  );
  lines.push(
    `- **Mode**: \`${report.options.mode}\` | **Iterations**: ${report.options.iterations} | **Workload**: \`${report.options.chromium ? "chromium" : "cpu-synthetic"}\`${report.options.dryRun ? " | **DRY-RUN (SIMULATED)**" : ""}`,
  );
  lines.push(
    `- **Provenance**: ${report.results.map((r) => `${r.runtime} (boot=\`${r.bootKind}\`, memory=\`${r.memoryKind}\`)`).join(" | ")}`,
  );
  lines.push("");

  if (u && k) {
    const bootLabel = u.bootKind === k.bootKind
      ? `Boot time (\`bootMs\`, ${bootKindLabel(u.bootKind)})`
      : "Boot time (`bootMs`, mixed provenance)";
    const workloadLabel = u.workloadType === k.workloadType
      ? `Workload (\`${u.workloadType}\`)`
      : `Workload (\`${u.workloadType}\` vs \`${k.workloadType}\`)`;
    const memoryLabel = u.memoryKind === k.memoryKind
      ? `Memory footprint (\`memoryMiB\`, ${memoryKindLabel(u.memoryKind)})`
      : "Memory footprint (`memoryMiB`, mixed provenance)";

    lines.push("| Metric | WASM Unkernel | x86 KVM | Comparison |");
    lines.push("|---|---:|---:|---|");
    lines.push(`| ${bootLabel} | ${fmtMetricWithKind(u.bootMs, " ms", u.bootKind)} | ${fmtMetricWithKind(k.bootMs, " ms", k.bootKind)} | ${cmp.boot.summary} |`);
    lines.push(`| Warm exec p50 (\`execP50Ms\`, n=${u.execIterations}) | ${fmtNum(u.execP50Ms, " ms")} | ${fmtNum(k.execP50Ms, " ms")} | ${cmp.execP50.summary} |`);
    lines.push(`| Warm exec p95 (\`execP95Ms\`, n=${u.execIterations}) | ${fmtNum(u.execP95Ms, " ms")} | ${fmtNum(k.execP95Ms, " ms")} | ${cmp.execP95.summary} |`);
    lines.push(`| ${workloadLabel} | ${fmtNum(u.workloadMs, " ms")} | ${fmtNum(k.workloadMs, " ms")} | ${cmp.workload.summary} |`);
    lines.push(`| ${memoryLabel} | ${fmtMetricWithKind(u.memoryMiB, " MiB", u.memoryKind)} | ${fmtMetricWithKind(k.memoryMiB, " MiB", k.memoryKind)} | ${cmp.memory.summary} |`);
    lines.push(`| Est. concurrent guests / 8 GiB (\`guestsPer8GiB\`, host RSS only) | ${fmtGuestsPer8GiB(u)} | ${fmtGuestsPer8GiB(k)} | ${cmp.guestsPer8GiB.summary} |`);
  } else {
    const r = u || k;
    lines.push(`| Metric | ${r.runtime === "unkernel" ? "WASM Unkernel" : "x86 KVM"} |`);
    lines.push("|---|---:|");
    lines.push(`| Boot time (\`bootMs\`, ${bootKindLabel(r.bootKind)}) | ${fmtMetricWithKind(r.bootMs, " ms", r.bootKind)} |`);
    lines.push(`| Warm exec p50 (\`execP50Ms\`, n=${r.execIterations}) | ${fmtNum(r.execP50Ms, " ms")} |`);
    lines.push(`| Warm exec p95 (\`execP95Ms\`, n=${r.execIterations}) | ${fmtNum(r.execP95Ms, " ms")} |`);
    lines.push(`| Workload (\`${r.workloadType}\`) | ${fmtNum(r.workloadMs, " ms")} |`);
    lines.push(`| Memory footprint (\`memoryMiB\`, ${memoryKindLabel(r.memoryKind)}) | ${fmtMetricWithKind(r.memoryMiB, " MiB", r.memoryKind)} |`);
    lines.push(`| Est. concurrent guests / 8 GiB (\`guestsPer8GiB\`, host RSS only) | ${fmtGuestsPer8GiB(r)} |`);
  }

  lines.push("");
  lines.push("## Notes");
  for (const r of report.results) {
    for (const note of r.notes) {
      lines.push(`- **[${r.runtime}]** ${note}`);
    }
  }
  lines.push(
    "- **Capacity note**: `guestsPer8GiB = floor(8192 / rssMiB)` is computed **only** when `memoryKind === \"host-rss\"` (never from guest-used RAM). It is a raw RSS ceiling; budget ~20% headroom for host OS, Node coordinator/runner overhead, and page cache.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.internalUnkernelWorker) {
    await runUnkernelWorkerMain();
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  const results = [];
  if (opts.mode === "unkernel" || opts.mode === "both") {
    results.push(await runUnkernelBenchmark(opts));
  }
  if (opts.mode === "kvm" || opts.mode === "both") {
    results.push(await runKvmBenchmark(opts));
  }

  const hostCpus = cpus();
  const report = {
    schemaVersion: 2,
    timestamp: new Date().toISOString(),
    host: {
      hostname: hostname(),
      platform: platform(),
      kernel: release(),
      arch: process.arch,
      cpuModel: hostCpus[0]?.model?.trim() || null,
      cpus: hostCpus.length,
      totalMemGiB: round1(totalmem() / (1024 ** 3)),
      node: process.version,
      kvmDevice: existsSync("/dev/kvm"),
      unkernelVersion: detectUnkernelVersion(),
    },
    options: {
      mode: opts.mode,
      iterations: opts.iterations,
      chromium: opts.chromium,
      dryRun: opts.dryRun,
    },
    results,
    comparison: buildComparison(results),
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderMarkdown(report));
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
