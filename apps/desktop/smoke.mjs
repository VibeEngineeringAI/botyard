import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import electron from "electron";

// Chromium uses this path in Unix sockets (108-byte limit). Keep the actual
// files in TMPDIR while presenting a short path for deeply nested checkouts.
const dir = process.platform === "linux" ? await open(tmpdir(), "r") : null;
const tmp = dir ? `/proc/${process.pid}/fd/${dir.fd}` : tmpdir();
const profile = await mkdtemp(join(tmp, "botyard-desktop-"));
try {
  const result = spawnSync(electron, [".", ...process.argv.slice(2), "--botyard-smoke", "--user-data-dir=" + profile], {
    stdio: "inherit", timeout: 45000, killSignal: "SIGKILL", env: { ...process.env, TMPDIR: tmp },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  await dir?.close();
}
