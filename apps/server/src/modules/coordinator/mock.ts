import { copyFile, open, readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CoordinatorError, type ComputerSpec, type ExecResult } from "@botyard/core";
import { ExportError, ImportError, guestFileLimit, outputLimit, truncated, type ComputerProvider, type Guest, type GuestStats } from "./provider.ts";

/**
 * The mock's disk is a JSON list of [path, base64] pairs. Anything else at that
 * path (a real VM image restored from a snapshot an unkernel computer made, for
 * instance) is ignored and the mock starts with an empty disk. Returns null when
 * there is no usable mock disk.
 */
async function readMockDisk(disk: string): Promise<Map<string, string> | null> {
  let handle;
  try {
    handle = await open(disk, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const head = Buffer.alloc(1);
    const { bytesRead } = await handle.read(head, 0, 1, 0);
    if (bytesRead === 0 || head[0] !== 0x5b /* [ */) return null;
  } finally {
    await handle.close();
  }
  try {
    const entries: unknown = JSON.parse(await readFile(disk, "utf8"));
    if (Array.isArray(entries) && entries.every(e => Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string")) {
      return new Map(entries as [string, string][]);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return null;
}

export class MockProvider implements ComputerProvider {
  readonly name = "mock";
  boots = 0;
  bootDelayMs = 0;
  failBoots = 0;
  /** When set, guests report this as their resource use. */
  stats?: GuestStats;
  /** Raise it to give later boots a new base image. */
  imageVersion = 1;
  currentImage(distro: string) {
    return Promise.resolve(distro === "none" ? undefined : `mock-${distro}:${this.imageVersion}`);
  }
  async boot(spec: ComputerSpec, disk: string, signal: AbortSignal): Promise<Guest> {
    signal.throwIfAborted();
    const image = await this.currentImage(spec.distro);
    this.boots++;
    if (this.bootDelayMs) await delay(this.bootDelayMs, undefined, { signal });
    if (this.failBoots > 0) {
      this.failBoots--;
      throw new Error("Mock boot failed.");
    }
    let files = await readMockDisk(disk);
    if (!files) {
      files = new Map();
      await writeFile(disk, "[]", { mode: 0o600 });
    }
    const state = files;
    let resolve!: () => void;
    const exited = new Promise<void>(done => { resolve = done; });
    const lifetime = new AbortController();
    function check() {
      if (lifetime.signal.aborted) throw new CoordinatorError("not_running", "The computer has stopped.");
    }
    async function flush() {
      await writeFile(disk + ".tmp", JSON.stringify([...state]), { mode: 0o600 });
      await rename(disk + ".tmp", disk);
    }
    function kill() {
      lifetime.abort();
      resolve();
      return Promise.resolve();
    }
    const guest: Guest = {
      image, exited, kill,
      ...(this.stats ? { stats: async () => ({ ...this.stats }) } : {}),
      async stop() { await flush(); await kill(); },
      async sync(copy) { check(); await flush(); await copyFile(disk, copy); },
      async readFile(path) {
        check();
        const value = state.get(path);
        if (value === undefined) throw new Error("The file does not exist.");
        if (Buffer.byteLength(value, "base64") > guestFileLimit) throw new Error("The guest file exceeds 5 MiB.");
        return Buffer.from(value, "base64");
      },
      async writeFile(path, content) { check(); state.set(path, Buffer.from(content).toString("base64")); },
      async exportFile(path, target, { maxBytes }) {
        check();
        const value = state.get(path);
        if (value === undefined) throw new ExportError("unreadable");
        const bytes = Buffer.from(value, "base64");
        if (bytes.byteLength > maxBytes) throw new ExportError("too_large");
        await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
        return { bytes: bytes.byteLength };
      },
      async importFile(source, path, { signal }) {
        check();
        signal?.throwIfAborted();
        if (state.has(path)) throw new ImportError("exists");
        const bytes = await readFile(source);
        signal?.throwIfAborted();
        check();
        if (state.has(path)) throw new ImportError("exists");
        state.set(path, bytes.toString("base64"));
        return { bytes: bytes.byteLength };
      },
      async exec(command, options) {
        const result: ExecResult = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        let remainingMs = options.timeoutMs ?? 60_000;
        const stopped = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
        for (const line of command.split(";")) {
          check();
          options.signal?.throwIfAborted();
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
            try { await delay(elapsed, undefined, { signal: stopped }); }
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
