import { copyFile, readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CoordinatorError, type ComputerSpec, type ExecResult } from "@botyard/core";
import { outputLimit, truncated, type ComputerProvider, type Guest } from "./provider.ts";

export class MockProvider implements ComputerProvider {
  readonly name = "mock";
  boots = 0;
  bootDelayMs = 0;
  failBoots = 0;
  async boot(_spec: ComputerSpec, disk: string, signal: AbortSignal): Promise<Guest> {
    signal.throwIfAborted();
    this.boots++;
    if (this.bootDelayMs) await delay(this.bootDelayMs, undefined, { signal });
    if (this.failBoots > 0) {
      this.failBoots--;
      throw new Error("Mock boot failed.");
    }
    let files = new Map<string, string>();
    try {
      files = new Map(JSON.parse(await readFile(disk, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await writeFile(disk, "[]", { mode: 0o600 });
    }
    let resolve!: () => void;
    const exited = new Promise<void>(done => { resolve = done; });
    const lifetime = new AbortController();
    function check() {
      if (lifetime.signal.aborted) throw new CoordinatorError("not_running", "The computer has stopped.");
    }
    async function flush() {
      await writeFile(disk + ".tmp", JSON.stringify([...files]), { mode: 0o600 });
      await rename(disk + ".tmp", disk);
    }
    function kill() {
      lifetime.abort();
      resolve();
      return Promise.resolve();
    }
    const guest: Guest = {
      exited, kill,
      async stop() { await flush(); await kill(); },
      async sync(copy) { check(); await flush(); await copyFile(disk, copy); },
      async readFile(path) {
        check();
        const value = files.get(path);
        if (value === undefined) throw new Error("The file does not exist.");
        return Buffer.from(value, "base64");
      },
      async writeFile(path, content) { check(); files.set(path, Buffer.from(content).toString("base64")); },
      async exec(command, options) {
        const result: ExecResult = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        let remainingMs = options.timeoutMs ?? 60_000;
        for (const line of command.split(";")) {
          check();
          const [name, ...args] = line.trim().split(/\s+/);
          const arg = args.join(" ").replace(/^(['"])(.*)\1$/, "$2");
          if (!name) continue;
          result.exitCode = 0;
          if (name === "exit") { result.exitCode = Number(arg || 0); break; }
          if (name === "echo") {
            const redirect = arg.match(/^(.*?)\s+>\s*(.+)$/);
            if (arg.endsWith(" >&2")) result.stderr += arg.slice(0, -4) + "\n";
            else if (redirect) await guest.writeFile(redirect[2]!, redirect[1]! + "\n");
            else result.stdout += arg + "\n";
          } else if (name === "cat") {
            if (arg) result.stdout += Buffer.from(await this.readFile(arg)).toString();
            else result.stdout += options.input ?? "";
          } else if (name === "sleep") {
            const ms = Number(arg) * 1000;
            const elapsed = Math.min(ms, remainingMs);
            try { await delay(elapsed, undefined, { signal: lifetime.signal }); }
            catch (error) { check(); throw error; }
            remainingMs -= elapsed;
            check();
            if (remainingMs <= 0) { result.exitCode = null; result.timedOut = true; break; }
          } else if (name === "poweroff") { await this.stop(); check(); }
          else if (name === "false") result.exitCode = 1;
          else if (name !== "true" && name) { result.exitCode = 127; result.stderr += "Command not found.\n"; }
        }
        for (const key of ["stdout", "stderr"] as const) {
          const data = Buffer.from(result[key]);
          if (data.length > outputLimit) result[key] = data.subarray(0, outputLimit).toString() + truncated;
        }
        return result;
      },
    };
    return guest;
  }
}
