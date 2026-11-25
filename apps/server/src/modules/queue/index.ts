import { createJobQueue } from "@botyard/queue";
import type { ServerModule } from "../../context.ts";

export default {
  name: "queue",
  setup(_app, ctx) {
    ctx.services.queue = createJobQueue({ docs: ctx.docs, now: ctx.now, workerId: ctx.config.hostId });
  },
} satisfies ServerModule;
