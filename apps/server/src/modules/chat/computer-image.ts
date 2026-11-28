import { fork } from "node:child_process";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { keys, newId } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { guestFileLimit } from "../coordinator/provider.ts";
import type { PngReply } from "./png-worker.ts";
import type { LeaseManager } from "./tools.ts";

let activeImages = 0;

function normalize(bytes: Uint8Array): Promise<Exclude<PngReply, { error: string }>> {
  if (!bytes.length || bytes.length > guestFileLimit) throw new Error("Choose a PNG file up to 5 MiB.");
  const child = fork(new URL("./png-worker.ts", import.meta.url), {
    execArgv: ["--max-old-space-size=96"], env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
  });
  return new Promise((resolve, reject) => {
    let reply: PngReply | undefined;
    let timedOut = false;
    // Terminating the process also stops native libvips work outside the JavaScript heap.
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 10_000);
    child.once("message", (value: PngReply) => { reply = value; });
    child.once("error", () => reject(new Error("Could not start the PNG decoder.")));
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error("The PNG took too long to process. Reduce its dimensions and try again."));
      else if (code !== 0 || !reply) reject(new Error("The PNG decoder stopped before it finished."));
      else if ("error" in reply) reject(new Error(reply.error));
      else resolve(reply);
    });
    child.send(bytes, error => { if (error) child.kill("SIGKILL"); });
  });
}

export function computerImageTool(ctx: AppContext, lease: LeaseManager, conversationId: string): ToolSet {
  return {
    computer_show_image: tool({
      description: "Show a static PNG screenshot or plot from your computer to everyone in this conversation. The computer is shared across your chats. Choose a file intended for this audience.",
      inputSchema: z.object({ path: z.string().min(1).max(4096), alt: z.string().trim().min(1).max(500) }),
      execute: async ({ path, alt }, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        // Read under the turn's lease, so a computer update in the same turn waits for it. The
        // processor slot is taken only after, so a boot or an update never holds one.
        const file = await lease.run(computer => computer.readFile(path));
        abortSignal?.throwIfAborted();
        if (activeImages >= 2) throw new Error("The image processor is busy. Try again shortly.");
        activeImages++;
        try {
          const { png, width, height } = await normalize(file);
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
