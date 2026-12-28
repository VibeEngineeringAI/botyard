import { z } from "zod";

export const dimensions = z.object({ cols: z.int().min(2).max(500), rows: z.int().min(1).max(250) });
