import { lookup } from "node:dns/promises";
import { CoordinatorPolicy, forMemberComputer, keys, mayManage, type Bot, type Computer, type Viewer } from "@botyard/core";
import type { Context } from "hono";
import { z } from "zod";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { requireChromiumImage } from "./alpine-image.ts";
import { updateBackupsFromEnv, type UpdateBackups } from "./backups.ts";
import { Coordinator, coordinatorLimits, maxExecMs } from "./coordinator.ts";
import { MockProvider } from "./mock.ts";
import { localAddresses, parseNetAllow, type NetPolicySpec } from "./netfilter.ts";
import type { ComputerProvider } from "./provider.ts";
import { forMemberComputerEvent } from "./records.ts";
import { shirudoLauncher, UnkernelProvider } from "./unkernel.ts";

const stopBody = z.object({ force: z.boolean().optional(), snapshot: z.boolean().optional() });
const updateBody = z.object({ force: z.boolean().optional() });
const commandBody = z.object({
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().max(maxExecMs, "A command may run for at most 10 minutes (600000 ms).").optional(),
});

/** What a guest may reach, worked out at each boot: the admin's allow-list, and this server's current addresses to refuse. */
export function networkPolicy(ctx: AppContext): () => Promise<NetPolicySpec> {
  const allow = parseNetAllow(ctx.config.env.BOTYARD_COMPUTER_NET_ALLOW);
  return async () => {
    const self = localAddresses();
    const host = URL.parse(ctx.config.publicUrl)?.hostname.replace(/^\[|\]$/g, "");
    if (host) {
      try { self.push(...(await lookup(host, { all: true })).map(a => a.address)); }
      catch { ctx.log("coordinator", "Could not resolve the public URL's host; only this machine's own addresses are refused as the server."); }
    }
    return { ...allow, selfAddresses: self };
  };
}

const forViewer = (viewer: Viewer, computer: Computer) => viewer.role === "admin" ? computer : forMemberComputer(computer);

/** `backups` replaces the bucket named by BOTYARD_COMPUTER_BACKUP_S3_* (tests pass a memory store). */
export function coordinatorModule(provider?: ComputerProvider, backups?: UpdateBackups): ServerModule {
  return {
    name: "coordinator",
    async setup(app, ctx) {
      const kind = ctx.config.env.BOTYARD_COMPUTERS ?? "unkernel";
      if (kind !== "mock" && kind !== "unkernel") throw new Error("BOTYARD_COMPUTERS must be unkernel or mock.");
      const launcher = shirudoLauncher(ctx.config.env.BOTYARD_SHIRUDO_DISK_GUARD);
      if (launcher && kind === "mock") throw new Error("The Shirudo disk guard requires the unkernel provider.");
      const alpineCpus = provider || kind === "mock" ? "1" : ctx.config.env.BOTYARD_ALPINE_VCPUS || "1";
      if (alpineCpus !== "1" && alpineCpus !== "2") throw new Error("BOTYARD_ALPINE_VCPUS must be 1 or 2.");
      const requireBrowser = ctx.config.env.BOTYARD_REQUIRE_CHROMIUM === "1";
      if (!provider && kind === "unkernel" && requireBrowser) await requireChromiumImage();
      const bucket = backups ?? await updateBackupsFromEnv(ctx.config.env);
      // Registered before the coordinator's own hook, so it closes after the coordinator has stopped (hooks run in reverse).
      if (bucket && !backups) ctx.onShutdown(() => bucket.store.close());
      const service = new Coordinator(ctx, provider ?? (kind === "mock" ? new MockProvider()
        : new UnkernelProvider(networkPolicy(ctx), launcher, alpineCpus === "2" ? 2 : 1, requireBrowser)), undefined, bucket);
      await service.initialize();
      ctx.services.coordinator = service;
      ctx.onShutdown(() => service.shutdown());
      const computer = async (id: string) => {
        const value = await service.get(id);
        if (!value) throw notFound("Computer");
        return value;
      };
      const shaped = (c: Context, value: Computer) => c.json(forViewer(viewerOf(c), value));
      // Work that ends or copies other people's use of a computer: the bot's creator or an admin only.
      const requireManager = async (c: Context, value: Computer, message: string) => {
        const bot = await ctx.docs.get<Bot>(keys.workspace, keys.bot(value.botId));
        if (!mayManage(viewerOf(c), bot?.data.createdBy)) throw new HttpError(403, "not_owner", message);
      };
      // Commands the exec route is running, per person and per computer. Only the process hosting a
      // computer can run its commands, so a computer's count is exact; a person's is per process.
      const { execPerPerson, execPerComputer } = coordinatorLimits(ctx.config.env);
      const running = { people: new Map<string, number>(), computers: new Map<string, number>() };
      const count = (map: Map<string, number>, key: string, by: number) => {
        const next = (map.get(key) ?? 0) + by;
        if (next) map.set(key, next);
        else map.delete(key);
      };
      app.get("/api/computers", async c => {
        const viewer = viewerOf(c);
        return c.json({ items: (await service.list()).map(item => forViewer(viewer, item)) });
      });
      app.get("/api/computers/events", async c => {
        const query = z.object({ limit: z.coerce.number().int().min(1).max(1000).optional(), computerId: z.string().optional() }).safeParse(c.req.query());
        if (!query.success) throw new HttpError(400, "invalid_request", "Event limit must be between 1 and 1000.");
        const items = await service.events(query.data);
        return c.json({ items: viewerOf(c).role === "admin" ? items : items.map(forMemberComputerEvent) });
      });
      app.get("/api/computers/:id", async c => shaped(c, await computer(c.req.param("id"))));
      app.post("/api/bots/:id/computer/start", async c => shaped(c, await service.start(c.req.param("id"))));
      app.post("/api/computers/:id/stop", async c => {
        const body = c.req.raw.body ? await readJson(c, stopBody) : {};
        if (body.force) {
          await requireManager(c, await computer(c.req.param("id")), "Only the bot's creator or an admin can force a computer to stop.");
        }
        return shaped(c, await service.stop(c.req.param("id"), body));
      });
      app.post("/api/computers/:id/snapshot", async c => {
        // A snapshot copies the whole disk while the guest runs.
        await requireManager(c, await computer(c.req.param("id")), "Only the bot's creator or an admin can save a running computer's disk.");
        return shaped(c, await service.snapshot(c.req.param("id")));
      });
      app.get("/api/computers/:id/backups", async c => c.json(await service.backups(c.req.param("id"))));
      app.post("/api/computers/:id/backups/:backupId/restore", async c => {
        await requireManager(c, await computer(c.req.param("id")), "Only the bot's creator or an admin can restore a backup.");
        return shaped(c, await service.restoreBackup(c.req.param("id"), c.req.param("backupId")));
      });
      app.post("/api/computers/:id/update", async c => {
        const body = c.req.raw.body ? await readJson(c, updateBody) : {};
        if (body.force) {
          await requireManager(c, await computer(c.req.param("id")), "Only the bot's creator or an admin can restart a computer that is in use.");
        }
        const result = await service.update(c.req.param("id"), body);
        return c.json({ ...result, computer: forViewer(viewerOf(c), result.computer) });
      });
      app.post("/api/computers/:id/exec", async c => {
        const { command, timeoutMs = 60_000 } = await readJson(c, commandBody);
        const doc = await computer(c.req.param("id"));
        const { userId } = viewerOf(c);
        if ((running.people.get(userId) ?? 0) >= execPerPerson) {
          throw new HttpError(429, "too_many_commands", `You already have ${execPerPerson} commands running. Wait for one to finish.`);
        }
        if ((running.computers.get(doc.id) ?? 0) >= execPerComputer) {
          throw new HttpError(429, "too_many_commands", `This computer is already running ${execPerComputer} commands. Wait for one to finish.`);
        }
        count(running.people, userId, 1);
        count(running.computers, doc.id, 1);
        try {
          // The lease is the policy's and is renewed while the command runs, so it ends soon after the request does.
          const handle = await service.acquire(doc.botId, { holder: `api:exec:${userId}` });
          const { leaseTtlSeconds } = await service.getPolicy();
          const renew = setInterval(() => {
            handle.heartbeat().catch(error => ctx.log("coordinator", "exec lease heartbeat failed", { computerId: doc.id, error: String(error) }));
          }, Math.max(1000, leaseTtlSeconds * 1000 / 3));
          try { return c.json(await handle.exec(command, { timeoutMs })); }
          finally {
            clearInterval(renew);
            await handle.release();
          }
        } finally {
          count(running.people, userId, -1);
          count(running.computers, doc.id, -1);
        }
      });
      app.get("/api/coordinator/policy", async c => c.json(await service.getPolicy()));
      app.put("/api/coordinator/policy", async c => c.json(await service.setPolicy(await readJson(c, CoordinatorPolicy))));
    },
  };
}
export default coordinatorModule();
