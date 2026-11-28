import type { PreparedDisk } from "./disk.ts";
import type { ComputerSpec, ExecOptions, ExecResult } from "@botyard/core";

export interface Guest {
  /** The data disk as booted. A provider without real disks leaves it out. */
  disk?: PreparedDisk;
  /** The base image it booted (see `Computer.image`). Unset when it has none. */
  image?: string;
  exited: Promise<string | void>;
  exec(command: string, options: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  /**
   * Copies a regular guest file of any size up to `maxBytes` to the new host file `target`.
   * Rejects with an ExportError, leaving no file at `target`, when it cannot.
   */
  exportFile(path: string, target: string, options: { maxBytes: number; timeoutMs: number }): Promise<{ bytes: number }>;
  /** Flush and copy a stable disk image for upload. */
  sync(copy: string): Promise<void>;
  stop(): Promise<void>;
  kill(): Promise<void>;
}

export interface ComputerProvider {
  name: "unkernel" | "mock";
  /** Extend child watchdogs only after the store acknowledges this host's heartbeat. */
  renewHostLease?(remainingMs: number): void;
  /** `keepFreeBytes`: what a copy made during boot (beyond growing the disk) must leave free on the data volume. */
  boot(spec: ComputerSpec, disk: string, signal: AbortSignal, options?: { keepFreeBytes?: number }): Promise<Guest>;
  /**
   * The image a boot of `distro` would use now, named as `Guest.image` names it. A computer
   * running another one has an update. Throws when the image a boot needs is missing or invalid.
   */
  currentImage(distro: string): Promise<string | undefined>;
}

/**
 * Milliseconds on the clock the coordinator and its VM children share for watchdog deadlines.
 * Node reads process.hrtime from CLOCK_MONOTONIC on Linux, which counts from boot for every
 * process on the machine (forked children stay in the parent's time namespace), and a wall-clock
 * step does not move it. It stands still while the machine is suspended, as do the timers.
 */
export const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;

const exportFailures = {
  too_large: "The file is larger than the limit for one shared file.",
  timeout: "Copying the file out of the computer took too long.",
  unreadable: "Could not read the file. Choose a regular file that the computer's user can read.",
} as const;

/** Why a guest file could not be copied out. The message holds no guest path or content, so it may cross the process boundary. */
export class ExportError extends Error {
  readonly reason: keyof typeof exportFailures;
  constructor(reason: keyof typeof exportFailures) {
    super(exportFailures[reason]);
    this.name = "ExportError";
    this.reason = reason;
  }
}

/** Maximum bytes returned by one guest file read, including binary chat images. */
export const guestFileLimit = 5 * 1024 * 1024;
export const outputLimit = 256 * 1024;
export const truncated = "\n[output truncated]";
export async function deadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
