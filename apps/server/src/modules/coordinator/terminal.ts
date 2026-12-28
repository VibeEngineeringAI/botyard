import type { SpawnProcessOptions } from "@botyard/core";

/** Loaded by every VM child process, so nothing here may import zod: the schema is in terminal-schema.ts. */
export type TerminalOptions = SpawnProcessOptions & { terminal?: { cols: number; rows: number } };
// Older runners ignore the optional dimensions. Use a distinct command so they fail closed.
export const terminalCommand = "botyard-pty-v1";
