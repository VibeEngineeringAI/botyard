import { streamSSE } from "hono/streaming";
import type { Health, SettingsView, StorageDriverView, StorageTestResult, StoragePlugin } from "@botyard/core";
import type { ServerModule } from "../../context.ts";
import { DRIVERS, loadPlugin, type DriverInfo } from "../../storage.ts";

const VERSION = "0.0.1";

async function timed(run: () => Promise<void>): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const started = performance.now();
  try {
    await run();
    return { ok: true, message: "Reachable and writable", latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), latencyMs: Math.round(performance.now() - started) };
  }
}

const settings: ServerModule = {
  name: "settings",
  setup(app, ctx) {
    app.get("/api/health", (c) => {
      const health: Health = {
        ok: true,
        version: VERSION,
        storage: { documents: ctx.config.documents, objects: ctx.config.objects },
        modules: ctx.modules,
      };
      return c.json(health);
    });

    app.get("/api/settings", async (c) => {
      const drivers: StorageDriverView[] = [];
      for (const kind of ["documents", "objects"] as const) {
        for (const [driver, info] of Object.entries(DRIVERS[kind]) as [string, DriverInfo][]) {
          let plugin: StoragePlugin | undefined;
          if (info.package) plugin = ctx.storagePlugins[info.package] ?? (await loadPlugin(info.package).catch(() => undefined));
          drivers.push({
            driver,
            label: info.label,
            cloud: info.cloud,
            kind,
            active: ctx.config[kind] === driver,
            env: (plugin?.env[driver] ?? []).map((entry) => ({ ...entry, set: Boolean(ctx.config.env[entry.name]) })),
          });
        }
      }
      const view: SettingsView = {
        version: VERSION,
        publicUrl: ctx.config.publicUrl,
        auth: { tokenRequired: Boolean(ctx.config.apiToken) },
        storage: { documents: ctx.config.documents, objects: ctx.config.objects, drivers },
      };
      return c.json(view);
    });

    app.post("/api/settings/storage/test", async (c) => {
      const result: StorageTestResult = {
        documents: await timed(() => ctx.docs.ping()),
        objects: await timed(() => ctx.objects.ping()),
      };
      return c.json(result);
    });

    app.get("/api/events", (c) =>
      streamSSE(c, async (stream) => {
        let open = true;
        const unsubscribe = ctx.events.subscribe((event) => {
          void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {
            open = false;
          });
        });
        stream.onAbort(() => {
          open = false;
        });
        await stream.writeSSE({ event: "ready", data: "{}" });
        while (open) {
          await stream.sleep(20_000);
          if (open) await stream.writeSSE({ event: "ping", data: "{}" }).catch(() => (open = false));
        }
        unsubscribe();
      }),
    );
  },
};

export default settings;
