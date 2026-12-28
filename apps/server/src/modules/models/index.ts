import { keys, ModelProfileInput, ModelProfilePatch, ModelPolicyInput, ModelPolicyPatch, QuickSetupInput } from "@botyard/core";
import { HttpError, type ServerModule } from "../../context.ts";
import { requireAdmin } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { readPatch } from "../bots/workspace.ts";
import { catalog } from "./catalog.ts";
import { directory } from "./directory.ts";
import { outageTracker } from "./outage.ts";
import { retentionDays, routingLog } from "./routing-log.ts";
import { usageStore } from "./usage.ts";

/**
 * Optional optimistic concurrency for policy edits: `?ifUpdatedAt=<updatedAt>`
 * of the policy the client read. The editor sends it so two admins never
 * silently overwrite each other's task cells; clients that omit it keep
 * last-write-wins. A query parameter rather than If-Match, because the shared
 * CORS policy only allows the authorization and content-type request headers.
 */
function ifUpdatedAt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (raw === "" || !Number.isSafeInteger(value)) throw new HttpError(400, "invalid_request", "ifUpdatedAt must be the policy's updatedAt.");
  return value;
}

const models: ServerModule = {
  name: "models",
  async setup(app, ctx) {
    const store = catalog(ctx);
    const usage = usageStore(ctx, retentionDays(ctx));
    const log = routingLog(ctx, usage);
    const outage = outageTracker(ctx);
    ctx.services.models = directory(ctx, store, async (decision) => {
      await Promise.all([log.record(decision), outage.observe(decision)]);
    });
    ctx.services.modelOutage = { status: outage.status };
    ctx.services.usage = { providerThisMonth: usage.providerThisMonth };

    let seeded = ctx.config.env.BOTYARD_SEED === "off";
    let seedPromise: Promise<void> | undefined;
    const hasProfiles = async () => (await ctx.docs.query(keys.workspace, { prefix: keys.modelProfile(""), limit: 1 })).items.length > 0;
    if (!seeded) {
      await store.seed();
      seeded = await hasProfiles();
    }
    const ensureSeeded = () => {
      if (seeded) return Promise.resolve();
      if (!seedPromise) {
        seedPromise = store.seed().then(
          async () => {
            seeded = await hasProfiles();
            seedPromise = undefined;
          },
          (error) => {
            seedPromise = undefined;
            throw error;
          },
        );
      }
      return seedPromise;
    };

    app.use("/api/models/*", async (c, next) => {
      requireAdmin(c);
      await ensureSeeded();
      await next();
    });
    app.use("/api/routing/*", async (c, next) => {
      requireAdmin(c);
      await next();
    });
    // Usage is figures about people: admins only, like routing. Both the bare path and what is under it.
    for (const path of ["/api/usage", "/api/usage/*"]) {
      app.use(path, async (c, next) => {
        requireAdmin(c);
        await next();
      });
    }
    app.get("/api/models/profiles", async c => c.json({ items: (await store.profiles()).map(doc => doc.data) }));
    app.post("/api/models/profiles", async c => c.json(await store.saveProfile(await readJson(c, ModelProfileInput)), 201));
    app.patch("/api/models/profiles/:id", async c => c.json(await store.saveProfile(await readPatch(c, ModelProfilePatch), c.req.param("id"))));
    app.delete("/api/models/profiles/:id", async c => c.json(await store.deleteProfile(c.req.param("id"))));
    app.get("/api/models/outage", async c => c.json(await outage.status()));
    app.get("/api/models/policies", async c => c.json({ items: (await store.policies()).map(doc => doc.data) }));
    app.get("/api/models/policies/:id", async c => c.json((await store.getPolicy(c.req.param("id"))).data));
    app.post("/api/models/policies", async c => c.json(await store.savePolicy(await readJson(c, ModelPolicyInput)), 201));
    app.patch("/api/models/policies/:id", async c =>
      c.json(await store.savePolicy(await readPatch(c, ModelPolicyPatch), c.req.param("id"), ifUpdatedAt(c.req.query("ifUpdatedAt")))));
    app.delete("/api/models/policies/:id", async c => c.json(await store.deletePolicy(c.req.param("id"))));
    app.post("/api/models/policies/:id/default", async c => c.json(await store.setDefault(c.req.param("id"))));
    app.post("/api/models/quick-setup", async c => c.json(await store.quickSetup(await readJson(c, QuickSetupInput))));
    app.get("/api/routing/decisions", async c => c.json(await log.list(c.req.query())));
    app.get("/api/routing/decisions/:id", async c => c.json(await log.get(c.req.param("id"))));
    app.get("/api/routing/summary", async c => {
      const { totals, limited } = await log.summary(c.req.query("days"));
      if (limited) c.header("X-Botyard-Summary-Limited", "true");
      return c.json(totals);
    });
    app.get("/api/usage", async c => c.json(await usage.report(c.req.query())));
    app.get("/api/usage/subjects/:kind/:id", async c => c.json(await usage.subject(c.req.param("kind"), c.req.param("id"), c.req.query("month"))));
    usage.start();
  },
};
export default models;
