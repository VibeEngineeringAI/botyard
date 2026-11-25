import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildCurl, hmacHex, idempotencyHeader, shellQuote, signatureHeaders } from "./signing.ts";

const hex = (secret: string, msg: string) => createHmac("sha256", secret).update(msg).digest("hex");
const body = '{"action":"published","note":"it\'s here"}';
const url = "http://localhost:8802/hooks/hook_1";

describe("signing", () => {
  it("matches node's HMAC-SHA256", async () => {
    expect(await hmacHex("whsec_test", body)).toBe(hex("whsec_test", body));
  });

  it("quotes single quotes for the shell", () => {
    expect(shellQuote("it's")).toBe(`'it'"'"'s'`);
  });

  it("signs a GitHub curl with the secret on screen, and sends the delivery header", async () => {
    const cmd = await buildCurl({ url, body, secret: "s3cret!!", signature: { scheme: "github" }, idempotency: { source: "header" } });
    expect(cmd).toContain(`-H 'X-Hub-Signature-256: sha256=${hex("s3cret!!", body)}'`);
    expect(cmd).toContain(`-H 'X-GitHub-Delivery: sample-0001'`);
    expect(cmd).toContain(`--data-binary ${shellQuote(body)}`);
    expect(cmd).not.toContain("<secret>");
  });

  it("signs Stripe's timestamp.body and leaves out the key header for JSON-path keys", async () => {
    const cmd = await buildCurl({ url, body, secret: "s3cret!!", timestamp: 1_800_000_000, signature: { scheme: "stripe" }, idempotency: { source: "json-path", jsonPath: "id" } });
    expect(cmd).toContain(`Stripe-Signature: t=1800000000,v1=${hex("s3cret!!", `1800000000.${body}`)}`);
    expect(cmd).not.toMatch(/Idempotency-Key|X-GitHub-Delivery/);
  });

  it("uses a <secret> placeholder and openssl when the secret is not on screen", async () => {
    const cmd = await buildCurl({ url, body, signature: { scheme: "hmac-sha256", header: "X-Feed-Signature" }, idempotency: { source: "header", header: "X-Event-Id" } });
    expect(cmd).toContain("openssl dgst -sha256 -hmac '<secret>'");
    expect(cmd).toContain('-H "X-Feed-Signature: $SIG"');
    expect(cmd).toContain("-H 'X-Event-Id: sample-0001'");
    expect(cmd).toContain('--data-binary "$BODY"');
  });

  it("needs no signature for scheme none", async () => {
    const cmd = await buildCurl({ url, body, signature: { scheme: "none" }, idempotency: { source: "body-hash" } });
    expect(cmd).not.toMatch(/Signature|openssl/);
    expect(idempotencyHeader({ scheme: "none" }, { source: "body-hash" })).toBeNull();
  });

  it("builds headers for an in-app test delivery", async () => {
    expect(await signatureHeaders({ scheme: "hmac-sha256" }, "k", "x")).toEqual({ "X-Signature": hex("k", "x") });
    await expect(signatureHeaders({ scheme: "github" }, undefined, "x")).rejects.toThrow("The secret is needed");
  });
});
