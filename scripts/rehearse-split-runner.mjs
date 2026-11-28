#!/usr/bin/env node
/**
 * End-to-end multi-process split-runner API rollout rehearsal over loopback TCP.
 *
 * Launches the real Botyard server entrypoint (`apps/server/src/index.ts`) in both roles:
 *   1. `BOTYARD_ROLE=runner` listening on a local TCP port (detachGraceMs = 300_000 ms).
 *   2. `BOTYARD_ROLE=api` (#1) backed by SQLite + FsObjectStore talking to the runner over HTTP.
 *   3. Creates a bot, starts its computer, writes a marker file via `POST /api/computers/:id/exec`,
 *      and records Runner PID, incarnation, and (for unkernel) kernel boot_id + uptime.
 *   4. Sends SIGTERM to API #1 and waits `--outage-seconds` (default 27s, past kernel-child.ts's
 *      25s local watchdog) while polling the runner to prove the guest survives untouched.
 *   5. Starts API #2 (new PID & session, same BOTYARD_HOST_ID & SQLite DB), verifies automatic
 *      reattachment and intact marker via `POST /api/computers/:id/exec`, then stops with
 *      `{ force: true, snapshot: true }` and confirms `dirtyLocal: false` and `lastSnapshot`.
 *
 * Usage:
 *   node scripts/rehearse-split-runner.mjs [--provider mock|unkernel] [--outage-seconds 27]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entrypoint = join(repoRoot, "apps/server/src/index.ts");

function parseArgs(argv) {
  let provider = "mock";
  let outageSeconds = 27;
  let detachGraceMs = 300_000;
  let readyTimeoutMs = 90_000;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--provider" && argv[i + 1]) provider = argv[++i];
    else if (arg === "--outage-seconds" && argv[i + 1]) outageSeconds = Number(argv[++i]);
    else if (arg === "--detach-grace-ms" && argv[i + 1]) detachGraceMs = Number(argv[++i]);
    else if (arg === "--ready-timeout-ms" && argv[i + 1]) readyTimeoutMs = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/rehearse-split-runner.mjs [--provider mock|unkernel] [--outage-seconds 27] [--detach-grace-ms 300000] [--ready-timeout-ms 90000]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (provider !== "mock" && provider !== "unkernel") {
    throw new Error("--provider must be mock or unkernel.");
  }
  if (!Number.isFinite(outageSeconds) || outageSeconds < 0) {
    throw new Error("--outage-seconds must be a non-negative number.");
  }
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0) {
    throw new Error("--ready-timeout-ms must be a positive number.");
  }
  return { provider, outageSeconds, detachGraceMs, readyTimeoutMs };
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForHttp(url, headers = {}, timeoutMs = 30_000, proc) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    if (proc && (proc.child.exitCode !== null || proc.child.signalCode !== null)) {
      throw new Error(`Process exited early (code=${proc.child.exitCode}, signal=${proc.child.signalCode}) while waiting for ${url}`);
    }
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return res;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url} (${lastError})`);
}

function startProcess(label, env) {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nodeArgs = nodeMajor === 24 ? ["--experimental-wasm-jspi", entrypoint] : [entrypoint];
  const logs = [];
  const child = spawn(process.execPath, nodeArgs, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const capture = (chunk) => {
    const text = chunk.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) logs.push(`[${label}] ${line}`);
    }
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const exited = new Promise((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  return { child, logs, exited };
}

async function stopProcess(proc, label) {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return proc.exited;
  const started = Date.now();
  proc.child.kill("SIGTERM");
  const result = await Promise.race([
    proc.exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} did not exit within 20s after SIGTERM`)), 20_000)),
  ]);
  return { ...result, elapsedMs: Date.now() - started };
}

async function main() {
  const { provider, outageSeconds, detachGraceMs, readyTimeoutMs } = parseArgs(process.argv.slice(2));
  const workDir = mkdtempSync(join(tmpdir(), "botyard-split-rehearsal-"));
  const runnerDataDir = join(workDir, "runner-data");
  const apiDataDir = join(workDir, "api-data");
  mkdirSync(runnerDataDir, { recursive: true });
  mkdirSync(apiDataDir, { recursive: true });

  const runnerPort = await freePort();
  const apiPort = await freePort();
  const runnerToken = randomBytes(24).toString("hex");
  const apiToken = randomBytes(24).toString("hex");
  const secretKey = randomBytes(32).toString("hex");
  const hostId = "botyard-api-rehearsal";
  const runnerUrl = `http://127.0.0.1:${runnerPort}`;
  const apiUrl = `http://127.0.0.1:${apiPort}`;

  const apiHeaders = {
    authorization: `Bearer ${apiToken}`,
    "content-type": "application/json",
  };
  const runnerHeaders = {
    authorization: `Bearer ${runnerToken}`,
  };

  let runnerProc;
  let api1Proc;
  let api2Proc;

  try {
    const runnerEnv = {
      BOTYARD_ROLE: "runner",
      BOTYARD_PORT: String(runnerPort),
      BOTYARD_HOST_ID: "runner-rehearsal-0",
      BOTYARD_DATA_DIR: runnerDataDir,
      BOTYARD_RUNNER_TOKEN: runnerToken,
      BOTYARD_RUNNER_DETACH_GRACE_MS: String(detachGraceMs),
      BOTYARD_COMPUTERS: provider,
      BOTYARD_LANDLOCK_WORKER: "off",
      BOTYARD_REQUIRE_CHROMIUM: "0",
    };

    if (provider === "unkernel" && Number(process.versions.node.split(".")[0]) === 24) {
      const launcher = join(workDir, "node24-jspi-launcher.sh");
      writeFileSync(launcher, `#!/bin/sh\nexec "$BOTYARD_WORKER_NODE" --experimental-wasm-jspi "$@"\n`);
      chmodSync(launcher, 0o755);
      runnerEnv.BOTYARD_WORKER_LAUNCHER = launcher;
    }

    const startedAt = new Date().toISOString();
    runnerProc = startProcess("runner", runnerEnv);
    await waitForHttp(`${runnerUrl}/healthz/ready`, {}, readyTimeoutMs, runnerProc);

    const makeApiEnv = () => ({
      BOTYARD_ROLE: "api",
      BOTYARD_PORT: String(apiPort),
      BOTYARD_HOST_ID: hostId,
      BOTYARD_PUBLIC_URL: apiUrl,
      BOTYARD_DATA_DIR: apiDataDir,
      BOTYARD_DOCUMENTS: "sqlite",
      BOTYARD_OBJECTS: "fs",
      BOTYARD_SECRET_KEY: secretKey,
      BOTYARD_API_TOKEN: apiToken,
      BOTYARD_COMPUTERS: "unkernel",
      BOTYARD_RUNNER_URLS: runnerUrl,
      BOTYARD_RUNNER_TOKEN: runnerToken,
      BOTYARD_API_DETACH_GRACE_MS: String(detachGraceMs),
      BOTYARD_LANDLOCK_WORKER: "off",
      BOTYARD_REQUIRE_CHROMIUM: "0",
    });

    api1Proc = startProcess("api1", makeApiEnv());
    await waitForHttp(`${apiUrl}/api/health/ready`, {}, readyTimeoutMs, api1Proc);

    const botRes = await fetch(`${apiUrl}/api/bots`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        name: "Rehearsal Bot",
        instructions: "Split-runner rollout rehearsal.",
        computer: {
          enabled: true,
          distro: provider === "unkernel" ? "alpine" : "alpine",
          memoryMiB: 512,
          diskMiB: 128,
          network: false,
          idleShutdownSeconds: 600,
        },
      }),
    });
    assert.equal(botRes.status, 201, `create bot failed: ${await botRes.clone().text()}`);
    const bot = await botRes.json();

    const startBegin = Date.now();
    const startRes = await fetch(`${apiUrl}/api/bots/${bot.id}/computer/start`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 200, `start computer failed: ${await startRes.clone().text()}`);
    const startedComputer = await startRes.json();
    const bootMs = Date.now() - startBegin;

    const marker = `survived-rollout-${randomBytes(8).toString("hex")}`;
    const writeCmd = provider === "unkernel"
      ? `mkdir -p /home/user/workspace && printf '%s\\n' '${marker}' > /home/user/workspace/survived.txt && printf '%s\\n' '${marker}' > /tmp/survived.txt && cat /proc/sys/kernel/random/boot_id && awk '{print $1}' /proc/uptime`
      : `echo ${marker} > survived.txt; cat survived.txt`;
    const exec1Res = await fetch(`${apiUrl}/api/computers/${startedComputer.id}/exec`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ command: writeCmd, timeoutMs: 60_000 }),
    });
    assert.equal(exec1Res.status, 200, `exec1 failed: ${await exec1Res.clone().text()}`);
    const exec1 = await exec1Res.json();
    assert.equal(exec1.exitCode, 0, `exec1 non-zero: ${JSON.stringify(exec1)}`);
    const exec1Lines = exec1.stdout.trim().split(/\r?\n/).filter(Boolean);
    const bootIdBefore = provider === "unkernel" ? exec1Lines[0] : undefined;
    const uptimeBefore = provider === "unkernel" ? Number(exec1Lines[1]) : undefined;

    const listBefore = await (await fetch(`${runnerUrl}/v1/guests`, { headers: runnerHeaders })).json();
    assert.equal(listBefore.items.length, 1, "expected 1 running guest on runner before API rollout");
    const guestBefore = listBefore.items[0];

    // Shut down API #1 cleanly (simulated Recreate rollout).
    const api1Stop = await stopProcess(api1Proc, "api1");
    assert.equal(api1Stop.code, 0, `API #1 did not exit cleanly: ${JSON.stringify(api1Stop)}`);

    // Keep API offline for outageSeconds while confirming runner & guest stay alive untouched.
    const outageStart = Date.now();
    const checkpoints = [];
    const stepMs = outageSeconds > 0 ? Math.max(1000, Math.floor((outageSeconds * 1000) / 3)) : 0;
    while (Date.now() - outageStart < outageSeconds * 1000) {
      const wait = Math.min(stepMs, outageSeconds * 1000 - (Date.now() - outageStart));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const listMid = await (await fetch(`${runnerUrl}/v1/guests`, { headers: runnerHeaders })).json();
      assert.equal(listMid.items.length, 1, "guest disappeared during API outage");
      assert.equal(listMid.items[0].incarnation, guestBefore.incarnation, "guest incarnation changed during API outage");
      checkpoints.push({ elapsedMs: Date.now() - outageStart, incarnation: listMid.items[0].incarnation });
    }
    const outageElapsedMs = Date.now() - outageStart;

    // Start API #2 against the SAME SQLite DB & runner.
    const api2Start = Date.now();
    api2Proc = startProcess("api2", makeApiEnv());
    await waitForHttp(`${apiUrl}/api/health/ready`, {}, readyTimeoutMs, api2Proc);
    const api2ReadyMs = Date.now() - api2Start;

    const listAfter = await (await fetch(`${runnerUrl}/v1/guests`, { headers: runnerHeaders })).json();
    assert.equal(listAfter.items.length, 1, "expected 1 running guest after API #2 startup");
    const guestAfter = listAfter.items[0];
    assert.equal(guestAfter.incarnation, guestBefore.incarnation, "guest incarnation changed on reattach");
    assert.notEqual(guestAfter.ownerSession, guestBefore.ownerSession, "ownerSession should rotate to API #2");

    const readCmd = provider === "unkernel"
      ? `cat /home/user/workspace/survived.txt && cat /tmp/survived.txt && cat /proc/sys/kernel/random/boot_id && awk '{print $1}' /proc/uptime`
      : `cat survived.txt`;
    const exec2Res = await fetch(`${apiUrl}/api/computers/${startedComputer.id}/exec`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ command: readCmd, timeoutMs: 60_000 }),
    });
    assert.equal(exec2Res.status, 200, `exec2 failed: ${await exec2Res.clone().text()}`);
    const exec2 = await exec2Res.json();
    assert.equal(exec2.exitCode, 0, `exec2 non-zero: ${JSON.stringify(exec2)}`);
    assert.ok(exec2.stdout.includes(marker), `marker missing after reattach: ${JSON.stringify(exec2)}`);
    let bootIdAfter;
    let uptimeAfter;
    if (provider === "unkernel") {
      const exec2Lines = exec2.stdout.trim().split(/\r?\n/).filter(Boolean);
      assert.equal(exec2Lines[0], marker, `workspace marker mismatch: ${JSON.stringify(exec2Lines)}`);
      assert.equal(exec2Lines[1], marker, `tmpfs marker mismatch: ${JSON.stringify(exec2Lines)}`);
      bootIdAfter = exec2Lines[2];
      uptimeAfter = Number(exec2Lines[3]);
      assert.equal(bootIdAfter, bootIdBefore, "kernel boot_id changed across API rollout");
      assert.ok(uptimeAfter > uptimeBefore, `kernel uptime did not advance (${uptimeBefore} -> ${uptimeAfter})`);
    }

    // Stop with explicit snapshot: true and verify dirtyLocal clears and lastSnapshot persists.
    const stopBegin = Date.now();
    const stopRes = await fetch(`${apiUrl}/api/computers/${startedComputer.id}/stop`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ force: true, snapshot: true }),
    });
    assert.equal(stopRes.status, 200, `stop+snapshot failed: ${await stopRes.clone().text()}`);
    const stopped = await stopRes.json();
    const stopSnapshotMs = Date.now() - stopBegin;
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.dirtyLocal, false);
    assert.ok(stopped.lastSnapshot?.sha256, "expected persisted lastSnapshot.sha256");

    const listFinal = await (await fetch(`${runnerUrl}/v1/guests`, { headers: runnerHeaders })).json();
    assert.equal(listFinal.items.length, 0, "expected 0 running guests after stop");

    const api2Stop = await stopProcess(api2Proc, "api2");
    const runnerStop = await stopProcess(runnerProc, "runner");
    assert.equal(api2Stop.code, 0);
    assert.equal(runnerStop.code, 0);

    const summary = {
      ok: true,
      startedAt,
      finishedAt: new Date().toISOString(),
      provider,
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      runnerPid: runnerProc.child.pid,
      api1Pid: api1Proc.child.pid,
      api2Pid: api2Proc.child.pid,
      computerId: startedComputer.id,
      incarnation: guestAfter.incarnation,
      ownerSessionBefore: guestBefore.ownerSession,
      ownerSessionAfter: guestAfter.ownerSession,
      bootMs,
      api1ShutdownMs: api1Stop.elapsedMs,
      outageElapsedMs,
      api2ReadyMs,
      stopSnapshotMs,
      markerVerified: true,
      ...(provider === "unkernel" ? { bootId: bootIdAfter, uptimeBefore, uptimeAfter } : {}),
      snapshot: {
        bytes: stopped.lastSnapshot.bytes,
        storedBytes: stopped.lastSnapshot.storedBytes,
        sha256Prefix: stopped.lastSnapshot.sha256.slice(0, 16),
      },
      checkpoints,
    };
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    for (const p of [runnerProc, api1Proc, api2Proc]) {
      if (p && p.logs.length > 0) {
        console.error(p.logs.slice(-30).join("\n"));
      }
    }
    throw error;
  } finally {
    for (const p of [api2Proc, api1Proc, runnerProc]) {
      if (p && p.child.exitCode === null && p.child.signalCode === null) {
        try { p.child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
