import type { ComputerSpec, ExecOptions, ExecResult } from "@botyard/core";

export interface Guest {
  /** The data disk as booted. A provider without real disks leaves it out. */
  disk?: { bytes: number; change: "created" | "grown" | "unchanged" | "grow-failed" };
  exited: Promise<void>;
  exec(command: string, options: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array): Promise<void>;
  /** Flush and copy a stable disk image for upload. */
  sync(copy: string): Promise<void>;
  stop(): Promise<void>;
  kill(): Promise<void>;
}

export interface ComputerProvider {
  name: "unkernel" | "mock";
  /** Extend child watchdogs only after the store acknowledges this host's heartbeat. */
  renewHostLease?(remainingMs: number): void;
  boot(spec: ComputerSpec, disk: string, signal: AbortSignal): Promise<Guest>;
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
