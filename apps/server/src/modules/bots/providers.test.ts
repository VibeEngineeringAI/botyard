import { afterEach, expect, it, vi } from "vitest";
import { keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import bots from "./index.ts";

afterEach(() => vi.restoreAllMocks());

it("stops reading a provider's model list past its size cap, when listing models and testing the connection", async () => {
  const { app, ctx, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  try {
    await ctx.docs.put(keys.workspace, keys.provider("prv_big"), {
      id: "prv_big", name: "Big", kind: "openai-compatible", baseUrl: "https://models.example.test/v1", headers: {}, createdAt: 0, updatedAt: 0,
    });
    let sent = 0;
    // An endless body with no content-length: the reader must give up, not buffer it all.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024 * 1024;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
      },
    }), { headers: { "content-type": "application/json" } }));
    const models = await app.request("/api/providers/prv_big/models");
    expect(models.status).toBe(502);
    expect((await models.json()).error.message).toBe("The provider's model list is too large.");
    expect(sent).toBeLessThan(12 * 1024 * 1024);
    const test = await (await app.request("/api/providers/prv_big/test", { method: "POST" })).json();
    expect(test).toMatchObject({ ok: false, message: "The provider's model list is too large." });

    // A declared length over the cap is refused before reading.
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response("{}", { headers: { "content-length": String(64 * 1024 * 1024) } }));
    const declared = await app.request("/api/providers/prv_big/models");
    expect(declared.status).toBe(502);
    expect((await declared.json()).error.message).toBe("The provider's model list is too large.");
  } finally {
    await close();
  }
});
