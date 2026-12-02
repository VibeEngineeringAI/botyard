import { serve, type ServerType } from "@hono/node-server";
import type { Server } from "node:http";
import { createApp } from "./app.ts";
import { LIBRARY_UPLOAD_PATH } from "./modules/library/index.ts";
import { HEADERS_TIMEOUT_MS, requestDeadline } from "./lib/request-deadline.ts";
import { startMetricsServer } from "./lib/telemetry.ts";
import { startRunner } from "./modules/coordinator/runner-server.ts";

/**
 * How long shutdown may take before the process exits anyway. Kubernetes waits
 * terminationGracePeriodSeconds (120 s in the Helm chart) before SIGKILL; the
 * default leaves room for the store to close cleanly inside it.
 */
function shutdownTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env.BOTYARD_SHUTDOWN_TIMEOUT_MS;
  if (raw === undefined || raw === "") return 100_000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`BOTYARD_SHUTDOWN_TIMEOUT_MS must be a positive whole number of milliseconds, not "${raw}".`);
  }
  return value;
}

async function main(): Promise<void> {
  if (process.env.BOTYARD_ROLE === "runner") {
    await startRunner(process.env);
    return;
  }

  const timeoutMs = shutdownTimeoutMs(process.env);
  const { app, ctx, shutdown } = await createApp();
  const metricsServer = await startMetricsServer({
    telemetry: ctx.telemetry,
    log: ctx.log,
    ...(process.env.BOTYARD_METRICS_HOST ? { host: process.env.BOTYARD_METRICS_HOST } : {}),
  });
  if (metricsServer) ctx.onShutdown(() => metricsServer.close(), "drain");

  // Every process role shares the shutdown path below.
  // requestTimeout 0 would also turn off Node's deadline for request headers; keep that one.
  // No server-wide deadline for a request's body to arrive: a Library upload may take hours. Every other
  // request keeps Node's default deadline (requestDeadline below).
  const server: ServerType | undefined = serve({ fetch: app.fetch, port: ctx.config.port, serverOptions: { requestTimeout: 0, headersTimeout: HEADERS_TIMEOUT_MS } }, (info) => {
    ctx.log("server", `Botyard listening on http://localhost:${info.port}`, {
      documents: ctx.config.documents,
      objects: ctx.config.objects,
      modules: ctx.modules,
    });
  });

  if (server) requestDeadline(server as Server, { exempt: (method, path) => method === "POST" && path === LIBRARY_UPLOAD_PATH });

  let listening: Promise<void> | undefined;
  /** Stops accepting connections (once) and resolves when every open one has ended. Idle keep-alive connections are dropped at once. */
  function stopListening(): Promise<void> {
    if (!server) return Promise.resolve();
    if (!listening) {
      const listener = server;
      listening = new Promise<void>((resolve) => listener.close(() => resolve()));
      if ("closeIdleConnections" in listener) listener.closeIdleConnections();
    }
    return listening;
  }

  if (server) {
    const listener = server;
    // Runs after the signal phase has ended live event streams and aborted ctx.shutdownSignal, and before computers
    // and stores shut down, so requests already in flight can finish. Anything still open at half the deadline is cut.
    ctx.onShutdown(async (remainingMs) => {
      const closed = stopListening();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cut = new Promise<"cut">((resolve) => {
        timer = setTimeout(() => resolve("cut"), Math.floor((remainingMs ?? timeoutMs) / 2));
        timer.unref();
      });
      const outcome = await Promise.race([closed, cut]);
      clearTimeout(timer);
      if (outcome === "cut" && "closeAllConnections" in listener) {
        ctx.log("server", "Some requests were still running at the shutdown deadline; their connections were closed.");
        listener.closeAllConnections();
        await closed;
      }
    }, "drain");
  }

  let stopping = false;
  async function stop(signal: string): Promise<void> {
    if (stopping) {
      ctx.log("server", `${signal} received again; exiting without finishing shutdown`);
      process.exit(1);
    }
    stopping = true;
    const deadlineAt = Date.now() + timeoutMs;
    ctx.log("server", `${signal} received, shutting down`, { timeoutMs });
    // Stop accepting connections before anything else; the drain step above waits for the ones already open.
    void stopListening();
    const timer = setTimeout(() => {
      ctx.log("server", `Shutdown did not finish within ${timeoutMs} ms; exiting.`);
      process.exit(1);
    }, timeoutMs);
    timer.unref();
    const remainingMs = Math.max(1000, deadlineAt - Date.now());
    const result = await shutdown(remainingMs);
    if (!result.ok) ctx.log("server", `Shutdown finished with ${result.errors.length} failed step(s).`);
    process.exit(result.ok ? (process.exitCode ?? 0) : 1);
  }
  const onSignal = (signal: string) => {
    stop(signal).catch((error: unknown) => {
      ctx.log("server", "Shutdown failed.", { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
      process.exit(1);
    });
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
}

await main();
