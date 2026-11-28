import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it } from "vitest";
import { keys, MemoryDocumentStore } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import bots from "../bots/index.ts";
import { createChatModule } from "../chat/index.ts";
import { fakeCoordinator, readChunks, scripted, streamedText } from "../chat/test-helpers.ts";
import models from "./index.ts";

it.each(["cold", "warm"])("counts a %s direct turn with one tool call and one answer", async warmth => {
  const now = () => 1_760_000_000_000;
  const counting = new AsyncLocalStorage<boolean>();
  const calls: string[] = [];
  const docs = new Proxy(new MemoryDocumentStore({ now }), {
    get(store, method: string) {
      const original = Reflect.get(store, method);
      if (typeof original !== "function") return original;
      return (...args: unknown[]) => {
        // Count work started by the request, including its event writes and background tasks.
        if (counting.getStore() && !(method === "query" && args[0] === keys.workspaceEvents)) {
          const key = typeof args[1] === "string" ? args[1] : (args[1] as { prefix?: string })?.prefix;
          calls.push([method, args[0], key].join(" "));
        }
        return Reflect.apply(original, store, args);
      };
    },
  });
  const model = scripted([{ tool: "computer_exec", input: { command: "pwd" } }, { text: "Done." }]);
  const chat = createChatModule({ resolveModel: () => model });
  const { app, ctx, close } = await createTestApp({ docs, modules: [bots, models, chat], now, config: { env: { BOTYARD_SEED: "on" } } });
  try {
    // Let startup work on the in-memory stores settle before the first turn.
    await new Promise<void>(resolve => setImmediate(resolve));
    const coordinator = fakeCoordinator();
    ctx.services.coordinator = coordinator;
    if (warmth === "warm") await ctx.services.models!.resolve("bot_atlas", "chat", "simple");
    await counting.run(true, async () => {
      const response = await app.request("/api/chat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "conv_atlas", message: { id: "input", role: "user", parts: [{ type: "text", text: "Run pwd." }] } }),
      });
      expect(streamedText(await readChunks(response))).toBe("Done.");
      await chat.idle();
    });
    expect(coordinator.log).toContain("exec pwd");
    expect(model.doStreamCalls).toHaveLength(2);
    const providerQueries = calls.filter(call => call === `query ${keys.workspace} ${keys.provider("")}`);
    expect(providerQueries.length).toBeLessThanOrEqual(warmth === "cold" ? 1 : 0);
    const totals = Object.fromEntries(["get", "query", "put", "delete", "transact"].map(method =>
      [method, calls.filter(call => call.startsWith(method)).length]));
    console.info(`${warmth} turn: ${calls.length} document-store calls`, totals);
  } finally {
    await close();
  }
});
