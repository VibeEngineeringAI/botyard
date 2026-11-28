import { afterEach, expect, it } from "vitest";
import { createTestApp, type BotyardApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import webhooksModule from "./index.ts";

let app: BotyardApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

it("ends a failed delivery job whose delivery record is gone instead of retrying its failure handler", async () => {
  let now = 1_000_000;
  app = await createTestApp({ modules: [queueModule, webhooksModule], now: () => now });
  // The webhooks worker starts on the next turn of the event loop.
  await new Promise((resolve) => setImmediate(resolve));
  const queue = app.ctx.services.queue!;
  const { id } = await queue.enqueue("webhooks", { endpointId: "hook_gone", deliveryId: "dlv_gone" }, { maxAttempts: 1 });
  await queue.drain("webhooks");
  expect(await queue.get("webhooks", id)).toMatchObject({ status: "failed" });
  // Past the claim a throwing failure handler would leave behind: nothing is offered again.
  now += 60 * 60_000;
  expect(await queue.drain("webhooks")).toBe(0);
});
