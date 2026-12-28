import { z } from "zod";
import type { SpawnProcessOptions } from "@botyard/core";

export const dimensions = z.object({ cols: z.int().min(2).max(500), rows: z.int().min(1).max(250) });
export type TerminalOptions = SpawnProcessOptions & { terminal?: z.infer<typeof dimensions> };
// Older runners ignore the optional dimensions. Use a distinct command so they fail closed.
export const terminalCommand = "botyard-pty-v1";
