#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(rootDir, ".tmp"), { recursive: true });
// What is already in the environment wins over the file.
const envFile = join(rootDir, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const webPort = process.env.PORT?.trim() || "5181";
const webOrigin = `http://localhost:${webPort}`;

const env = { ...process.env };
const trusted = (env.BOTYARD_TRUSTED_ORIGINS ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
if (!trusted.includes(webOrigin)) {
  trusted.push(webOrigin);
  env.BOTYARD_TRUSTED_ORIGINS = trusted.join(",");
}

const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const targets = ["@botyard/server", "@botyard/web"];
const children = targets.map((pkg) =>
  spawn(pnpmCmd, ["--filter", pkg, "dev"], {
    cwd: rootDir,
    env,
    stdio: "inherit",
  }),
);

let shuttingDown = false;
let remaining = children.length;
let finalExitCode = 0;
let forceTimer;

function finishIfDone() {
  if (remaining > 0) return;
  if (forceTimer) clearTimeout(forceTimer);
  process.exit(finalExitCode);
}

function shutdown(signal, exitCode) {
  if (shuttingDown) {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    process.exit(exitCode ?? 1);
  }
  shuttingDown = true;
  if (exitCode !== undefined && finalExitCode === 0) finalExitCode = exitCode;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  }
  forceTimer = setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    process.exit(finalExitCode || 1);
  }, 35_000);
  forceTimer.unref();
  finishIfDone();
}

for (const child of children) {
  child.on("error", (error) => {
    console.error(`[dev] Failed to start child process: ${error.message}`);
    remaining = Math.max(0, remaining - 1);
    shutdown("SIGTERM", 1);
  });
  child.on("exit", (code, signal) => {
    remaining = Math.max(0, remaining - 1);
    if (!shuttingDown) {
      const exitCode = code ?? (signal ? 1 : 0);
      shutdown("SIGTERM", exitCode);
    } else {
      if (code && finalExitCode === 0) finalExitCode = code;
      finishIfDone();
    }
  });
}

process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGTERM", () => shutdown("SIGTERM", 0));
