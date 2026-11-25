import { CoordinatorPolicy } from "@botyard/core";
import { z } from "zod";
import { HttpError, notFound, type ServerModule } from "../../context.ts";
import { readJson } from "../../lib/http.ts";
import { Coordinator } from "./coordinator.ts";
import { MockProvider } from "./mock.ts";
import type { ComputerProvider } from "./provider.ts";
import { UnkernelProvider } from "./unkernel.ts";

const stopBody = z.object({ force: z.boolean().optional(), snapshot: z.boolean().optional() });
const commandBody = z.object({ command: z.string().min(1), timeoutMs: z.number().int().positive().max(2_147_480_000).optional() });

export function coordinatorModule(provider?: ComputerProvider): ServerModule {
  return {
    name: "coordinator",
    async setup(app, ctx) {
      const kind = ctx.config.env.BOTYARD_COMPUTERS ?? "unkernel";
      if (kind !== "mock" && kind !== "unkernel") throw new Error("BOTYARD_COMPUTERS must be unkernel or mock.");
      const service = new Coordinator(ctx, provider ?? (kind === "mock" ? new MockProvider() : new UnkernelProvider()));
      await service.initialize();
      ctx.services.coordinator = service;
      ctx.onShutdown(() => service.shutdown());
      const computer = async (id: string) => {
        const value = await service.get(id);
        if (!value) throw notFound("Computer");
        return value;
      };
      app.get("/api/computers", async c => c.json({ items: await service.list() }));
      app.get("/api/computers/events", async c => {
        const query = z.object({ limit: z.coerce.number().int().min(1).max(1000).optional(), computerId: z.string().optional() }).safeParse(c.req.query());
        if (!query.success) throw new HttpError(400, "invalid_request", "Event limit must be between 1 and 1000.");
        return c.json({ items: await service.events(query.data) });
      });
      app.get("/api/computers/:id", async c => c.json(await computer(c.req.param("id"))));
      app.post("/api/bots/:id/computer/start", async c => c.json(await service.start(c.req.param("id"))));
      app.post("/api/computers/:id/stop", async c => {
        const body = c.req.raw.body ? await readJson(c, stopBody) : {};
        return c.json(await service.stop(c.req.param("id"), body));
      });
      app.post("/api/computers/:id/snapshot", async c => c.json(await service.snapshot(c.req.param("id"))));
      app.post("/api/computers/:id/exec", async c => {
        const { command, timeoutMs = 60_000 } = await readJson(c, commandBody);
        const doc = await computer(c.req.param("id"));
        const handle = await service.acquire(doc.botId, { holder: "api:exec", ttlSeconds: Math.ceil(timeoutMs / 1000) + 10 });
        try { return c.json(await handle.exec(command, { timeoutMs })); }
        finally { await handle.release(); }
      });
      app.get("/api/coordinator/policy", async c => c.json(await service.getPolicy()));
      app.put("/api/coordinator/policy", async c => c.json(await service.setPolicy(await readJson(c, CoordinatorPolicy))));
    },
  };
}
export default coordinatorModule();
