import { expect, it } from "vitest";
import { createTestApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import coordinator from "./index.ts";

it("restricts workspace requests and staging to the owning admin and computer", async () => {
  const server = await createTestApp({ modules: [coordinator], config: { env: { BOTYARD_COMPUTERS: "mock" } } });
  const url = "/api/computers/a/workspace";
  const call = (body: object, userId = "alice", role = "admin", path = url) => server.app.request(path, {
    method: "POST", headers: { [TEST_VIEWER_HEADER]: JSON.stringify({ role, userId }), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const upload = { action: "upload", size: 32, path: "/tmp/a" };
    expect((await call(upload, "alice", "member")).status).toBe(403);
    expect((await call(upload, "alice", "member", url + "/id/0")).status).toBe(403);
    expect((await call({ ...upload, size: 256 * 1024 * 1024 + 1 })).status).toBe(400);
    expect((await call({ ...upload, path: "/tmp/../etc/a" })).status).toBe(400);
    expect((await call({ ...upload, path: "/etc/a" })).status).toBe(403);
    const { id } = await (await call(upload)).json() as { id: string };
    const close = { action: "close", id };
    expect((await call(close, "bob")).status).toBe(404);
    expect((await call(close, "alice", "admin", "/api/computers/b/workspace")).status).toBe(404);
    expect((await call(close)).status).toBe(200);
    expect((await call(close)).status).toBe(404);
  } finally { await server.close(); }
});
