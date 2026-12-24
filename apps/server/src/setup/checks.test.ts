import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { keys, MemoryDocumentStore, MemoryObjectStore, type SetupCheck, type SetupReport } from "@botyard/core";
import { createTestApp, loadConfig } from "../app.ts";
import settings from "../modules/settings/index.ts";
import { runSetupChecks } from "./checks.ts";
import { doctor, formatChecks } from "./doctor.ts";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "botyard-doctor-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const offline: typeof fetch = async () => { throw new Error("offline"); };
const find = (checks: SetupCheck[], id: SetupCheck["id"]) => checks.find((check) => check.id === id);

async function check(env: Record<string, string>, docs = new MemoryDocumentStore(), fetchImpl = offline) {
  const config = loadConfig({ BOTYARD_DATA_DIR: dir, PATH: process.env.PATH, ...env });
  return runSetupChecks({ config, stores: { docs, objects: new MemoryObjectStore() }, fetch: fetchImpl });
}

it("tells a fresh workspace what is left, without calling it broken", async () => {
  const checks = await check({});
  for (const id of ["address", "sso", "models", "people"] as const) expect(find(checks, id), id).toMatchObject({ status: "todo", fix: expect.any(String) });
  expect(find(checks, "settings")!.status).toBe("ok");
});

it("counts people, admins and real model providers", async () => {
  const docs = new MemoryDocumentStore();
  const user = (id: string, role: string, disabled = false) => docs.put(keys.workspace, keys.user(id), { id, role, disabled, name: id, email: `${id}@example.com` });
  await user("a", "member");
  await user("gone", "admin", true);
  expect(find(await check({}, docs), "people")).toMatchObject({ status: "error", message: expect.stringContaining("Nobody can manage") });
  await user("b", "admin");
  expect(find(await check({}, docs), "people")).toMatchObject({ status: "todo", fix: expect.stringContaining("under Users") });
  const mapped = { BOTYARD_OIDC_ISSUER: "https://id.example.com", BOTYARD_OIDC_CLIENT_ID: "c", BOTYARD_ADMIN_EMAILS: "b@example.com" };
  expect(find(await check(mapped, docs), "people")!.fix).toContain("BOTYARD_ADMIN_EMAILS");
  await user("c", "admin");
  await docs.put(keys.workspace, keys.provider("p"), { id: "p", kind: "openai", name: "OpenAI" });
  const checks = await check({}, docs);
  expect(find(checks, "people")).toMatchObject({ status: "ok", message: "3 people, 2 admins." });
  expect(find(checks, "models")!.status).toBe("ok");
});

it("checks the public address and the identity provider", async () => {
  const env = { BOTYARD_PUBLIC_URL: "https://b.example.com", BOTYARD_OIDC_ISSUER: "https://id.example.com", BOTYARD_OIDC_CLIENT_ID: "c" };
  const failed = await check(env);
  expect(find(failed, "address")!.status).toBe("warning");
  expect(find(failed, "sso")!.status).toBe("error");
  const answers: typeof fetch = async (input) =>
    String(input).startsWith("https://b.example.com/api/health")
      ? Response.json({ ok: true, version: "1" })
      : Response.json({ issuer: "https://id.example.com", authorization_endpoint: "https://id.example.com/a", token_endpoint: "https://id.example.com/t", jwks_uri: "https://id.example.com/k" });
  const good = await check(env, undefined, answers);
  expect(find(good, "address")!.status).toBe("ok");
  expect(find(good, "sso")).toMatchObject({ status: "ok", message: expect.stringContaining("https://b.example.com/api/auth/oidc/callback") });
});

it("reports a store that fails, once per store", async () => {
  const docs = new MemoryDocumentStore();
  docs.ping = async () => { throw new Error("access denied"); };
  expect(find(await check({}, docs), "documents")).toMatchObject({ status: "error", message: expect.stringContaining("access denied") });
});

it("doctor creates nothing before the first start, and explains storage it cannot open", async () => {
  const data = join(dir, "data");
  const fresh = await doctor({ BOTYARD_DATA_DIR: data });
  expect(find(fresh, "documents")!.status).toBe("todo");
  const { existsSync } = await import("node:fs");
  expect(existsSync(data)).toBe(false);
  const broken = await doctor({ BOTYARD_DATA_DIR: data, BOTYARD_DOCUMENTS: "postgres" });
  expect(find(broken, "documents")!.message).toContain("Unknown BOTYARD_DOCUMENTS driver");
  expect(formatChecks(broken)).toMatch(/PROBLEM {2}Records .*\n[^]*problems to fix\./);
});

it("answers admins at GET /api/settings/setup and refuses members", async () => {
  const a = await createTestApp({ modules: [settings], config: { dataDir: dir, env: {} } });
  try {
    const report = (await (await a.app.request("/api/settings/setup")).json()) as SetupReport;
    expect(report.checks.map((item) => item.id)).toContain("sso");
    const member = await a.app.request("/api/settings/setup", { headers: { "x-botyard-test-viewer": JSON.stringify({ role: "member" }) } });
    expect(member.status).toBe(403);
  } finally {
    await a.close();
  }
});
