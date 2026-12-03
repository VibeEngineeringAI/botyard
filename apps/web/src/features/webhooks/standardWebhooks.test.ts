import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SCHEMES, draftFrom, isStandardSecret, validateEndpoint } from "./model.ts";
import { buildCurl, buildPython, idempotencyHeader, signatureHeaders, standardKeyBytes, standardWebhookHeaders } from "./signing.ts";

const secret = "whsec_" + Buffer.alloc(32, 9).toString("base64");
const key = Buffer.alloc(32, 9);
const sign = (id: string, ts: number, body: string) => createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
const url = "http://localhost:8802/hooks/hook_1";
const body = '{"type":"sample.created"}';
const standard = { signature: { scheme: "standard-webhooks" as const }, idempotency: { source: "header" as const, header: "webhook-id" } };

describe("Standard Webhooks in the browser", () => {
  it("decodes whsec_ secrets and signs id.timestamp.body like the server", async () => {
    expect([...standardKeyBytes(secret)]).toEqual([...key]);
    expect([...standardKeyBytes(secret.slice(6))]).toEqual([...key]);
    expect(() => standardKeyBytes("whsec_not base64!")).toThrow("must be base64");
    expect(await standardWebhookHeaders(secret, "msg_1", 1_800_000_000, body)).toEqual({
      "webhook-id": "msg_1",
      "webhook-timestamp": "1800000000",
      "webhook-signature": `v1,${sign("msg_1", 1_800_000_000, body)}`,
    });
    // An in-app test signs the key it sends as webhook-id.
    const headers = await signatureHeaders({ scheme: "standard-webhooks" }, secret, body, 1_800_000_000, "msg_test");
    expect(headers["webhook-id"]).toBe("msg_test");
    expect(idempotencyHeader({ scheme: "standard-webhooks" }, { source: "header" })).toBe("webhook-id");
  });

  it("builds a signed curl with the secret on screen, and an openssl one without it", async () => {
    const signed = await buildCurl({ url, body, secret, timestamp: 1_800_000_000, ...standard });
    expect(signed).toContain("-H 'webhook-id: msg_sample0001'");
    expect(signed).toContain("-H 'webhook-timestamp: 1800000000'");
    expect(signed).toContain(`-H 'webhook-signature: v1,${sign("msg_sample0001", 1_800_000_000, body)}'`);
    expect(signed).not.toMatch(/Idempotency-Key|<secret>/);
    const placeholder = await buildCurl({ url, body, ...standard });
    expect(placeholder).toContain("SECRET='<secret>'");
    expect(placeholder).toContain('openssl dgst -sha256 -mac HMAC -macopt "hexkey:$KEY" -binary | base64');
    expect(placeholder).toContain('-H "webhook-signature: v1,$SIG"');
  });

  it("builds a dependency-free Python sender", () => {
    const script = buildPython({ url, body, secret, ...standard });
    expect(script).toContain(`secret = "${secret}"`);
    expect(script).toContain('key = base64.b64decode(secret.removeprefix("whsec_"))');
    expect(script).toContain('f"{msg_id}.{ts}.".encode() + body');
    expect(script).toContain('body = json.dumps({"type": "sample.created"}).encode()');
    expect(script).not.toContain("Idempotency-Key");
    const github = buildPython({ url, body: '{"ok":true,"n":null}', signature: { scheme: "github" }, idempotency: { source: "header" } });
    expect(github).toContain('secret = "<secret>"');
    expect(github).toContain('json.dumps({"ok": True, "n": None})');
    expect(github).toContain('headers["X-GitHub-Delivery"] = "sample-0001"');
  });

  it("defaults new endpoints to Standard Webhooks, checks pasted secrets, and targets a bot from ?botId", () => {
    expect(SCHEMES[0]!.key).toBe("standard-webhooks");
    const d = draftFrom();
    expect(d).toMatchObject({ scheme: "standard-webhooks", targetType: "routine" });
    expect(draftFrom(undefined, { botId: "b_atlas" })).toMatchObject({ targetType: "bot", botId: "b_atlas" });
    expect(isStandardSecret(secret)).toBe(true);
    expect(isStandardSecret("whsec_from_sender")).toBe(false);
    const named = { ...d, name: "Hook", routineId: "rtn_1" };
    expect(validateEndpoint({ ...named, secret: "whsec_from_sender" }, true).secret).toMatch(/base64/);
    expect(validateEndpoint({ ...named, secret }, true).secret).toBeUndefined();
    expect(validateEndpoint({ ...named, scheme: "github", secret: "whsec_from_sender" }, true).secret).toBeUndefined();
  });
});
