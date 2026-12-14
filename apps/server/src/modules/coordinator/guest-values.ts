// Runtime constants, errors, and small helpers shared with kernel-child.ts.
// Keep this module free of @botyard/core and zod runtime imports so VM child processes start fast.
import type { SpawnError as CoreSpawnError } from "@botyard/core";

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

const importFailures = {
  exists: "A file already exists at that path on the computer. Choose another path.",
  timeout: "Copying the file into the computer took too long.",
  unwritable: "Could not write the file on the computer. Choose a path in a folder the computer's user can write to, with room on its disk.",
} as const;

/** Why a file could not be copied into a guest. Like ExportError, the message holds no path or content. */
export class ImportError extends Error {
  readonly reason: keyof typeof importFailures;
  constructor(reason: keyof typeof importFailures) {
    super(importFailures[reason]);
    this.name = "ImportError";
    this.reason = reason;
  }
}

const spawnFailures: Record<CoreSpawnError["reason"], string> = {
  not_found: "The command was not found on the computer.",
  permission_denied: "The command on the computer is not executable.",
  limit_exceeded: "Too many stdio processes are already open on the computer.",
  invalid: "The command or arguments are invalid.",
};

/**
 * Child-process mirror of @botyard/core's SpawnError so kernel-child.ts does not load @botyard/core
 * or zod at startup. The parent reconstructs @botyard/core's SpawnError from IPC `spawnReason`.
 */
export class SpawnError extends Error {
  readonly reason: CoreSpawnError["reason"];
  constructor(reason: CoreSpawnError["reason"], options?: { cause?: unknown }) {
    super(spawnFailures[reason], options);
    this.name = "SpawnError";
    this.reason = reason;
  }
}

/** Maximum bytes returned by one guest file read, including binary chat images. */
export const guestFileLimit = 5 * 1024 * 1024;
export const outputLimit = 256 * 1024;
export const truncated = "\n[output truncated]";

/** Maximum queued bytes waiting for an initial stdout listener or pending write. */
export const STDIO_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
/** Maximum buffered/forwarded stderr bytes per stdio process to prevent OOM on noisy processes. */
export const STDIO_MAX_STDERR_BYTES = 64 * 1024;
/** Maximum concurrent stdio processes per guest VM. */
export const MAX_GUEST_STDIO_SESSIONS = 16;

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
