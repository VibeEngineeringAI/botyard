import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";

const { app, ctx, close } = await createApp();

const server = serve({ fetch: app.fetch, port: ctx.config.port }, (info) => {
  ctx.log("server", `Botyard listening on http://localhost:${info.port}`, {
    documents: ctx.config.documents,
    objects: ctx.config.objects,
    modules: ctx.modules,
  });
});

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  ctx.log("server", `${signal} received, shutting down`);
  server.close();
  const timer = setTimeout(() => process.exit(1), 30_000);
  timer.unref();
  await close();
  process.exit(0);
}
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));
