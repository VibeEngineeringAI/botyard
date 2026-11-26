import { Worker } from "node:worker_threads";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { keys, newId } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { guestFileLimit } from "../coordinator/provider.ts";
import type { LeaseManager } from "./tools.ts";

interface ImagePixels {
  png: Uint8Array;
  width: number;
  height: number;
}

const invalidImage = "Choose a non-interlaced PNG up to 5 MiB and 4 megapixels, with each side at most 8192 pixels.";
let activeImages = 0;

async function normalize(bytes: Uint8Array): Promise<ImagePixels> {
  if (!bytes.length || bytes.length > guestFileLimit) throw new Error(invalidImage);
  const worker = new Worker(new URL("./png-worker.ts", import.meta.url), {
    workerData: bytes, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 },
  });
  const timeout = setTimeout(() => void worker.terminate(), 10_000);
  try {
    return await new Promise<ImagePixels>((resolve, reject) => {
      worker.once("message", (image: ImagePixels | null) => image ? resolve(image) : reject(new Error(invalidImage)));
      worker.once("error", () => reject(new Error("Could not process the PNG.")));
      worker.once("exit", () => reject(new Error("Processing the PNG stopped before it finished.")));
    });
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
}

export function computerImageTool(ctx: AppContext, lease: LeaseManager, conversationId: string): ToolSet {
  return {
    computer_show_image: tool({
      description: "Show a PNG screenshot or plot from your computer to everyone in this conversation. The computer is shared across your chats. Choose a file intended for this audience.",
      inputSchema: z.object({ path: z.string().min(1).max(4096), alt: z.string().trim().min(1).max(500) }),
      execute: async ({ path, alt }, { abortSignal }) => {
        const computer = await lease.get();
        abortSignal?.throwIfAborted();
        if (activeImages >= 2) throw new Error("The image processor is busy. Try again shortly.");
        activeImages++;
        try {
          const { png, width, height } = await normalize(await computer.readFile(path));
          abortSignal?.throwIfAborted();
          const imageId = newId("img", ctx.now());
          const key = keys.messageParts(conversationId, imageId);
          try {
            await ctx.objects.put(key, png, { contentType: "image/png", ifAbsent: true });
          } catch (cause) {
            throw new Error("Could not save the image to this conversation.", { cause });
          }
          if (abortSignal?.aborted) {
            await ctx.objects.delete(key);
            abortSignal.throwIfAborted();
          }
          return { imageId, alt, width, height, bytes: png.byteLength };
        } finally {
          activeImages--;
        }
      },
    }),
  };
}
