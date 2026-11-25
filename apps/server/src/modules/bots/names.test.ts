import { afterAll, describe, expect, it } from "vitest";
import { keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import bots from "./index.ts";

describe("bot names", async () => {
  const { app, ctx, close } = await createTestApp({ modules: [bots], config: { env: { BOTYARD_SEED: "off" } } });
  afterAll(close);
  await ctx.docs.put(keys.workspace, keys.provider("prv_demo"), { id: "prv_demo", name: "Demo", kind: "mock", headers: {}, createdAt: 1, updatedAt: 1 });
  const create = (name: string) =>
    app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, routing: { primary: { provider: "prv_demo", model: "demo" } } }),
    });

  it("treats case, width and spacing variants of a name as the same bot", async () => {
    expect((await create("Atlas")).status).toBe(201);
    expect((await create("ATLAS")).status).toBe(409);
    for (const variant of ["Atlas ", " Atlas", "Ａｔｌａｓ", "At las"]) {
      const response = await create(variant);
      expect([400, 409], JSON.stringify(variant)).toContain(response.status);
    }
    expect((await create("Atlas Two")).status).toBe(201);
    expect((await create("atlas  two")).status).toBe(400);
  });
});
