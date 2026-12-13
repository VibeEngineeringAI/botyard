import { describe, expect, it } from "vitest";
import { createLogger, currentLogContext, redactLogValue, runWithLogContext, updateLogContext } from "./logger.ts";

describe("structured logging", () => {
  it("writes one JSON record per line, honoring explicit levels and reserved fields", () => {
    const lines: string[] = [];
    const log = createLogger({ now: () => 0, env: { NODE_ENV: "production", BOTYARD_LOG_LEVEL: "warn" }, write: (line) => lines.push(line) });
    log.info("server", "filtered");
    log.debug("server", "filtered");
    log("storage", "failed\nhere", { error: new Error("failure"), ts: "forged", msg: "forged" });
    log.child({ service: "jobs", attempt: 2 }).warn("worker", "retrying");
    log("worker", "recovering", { level: "warn" });
    log("error", "failed again");
    expect(lines).toHaveLength(4);
    expect(lines.map((line) => JSON.parse(line).level)).toEqual(["error", "warn", "warn", "error"]);
    expect(lines[0]!.split("\n")).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ts: "1970-01-01T00:00:00.000Z", msg: "failed\nhere", scope: "storage", error: { name: "Error", message: "failure" } });
    expect(JSON.parse(lines[1]!)).toMatchObject({ service: "jobs", attempt: 2 });
  });

  it("writes compact pretty output and escapes embedded newlines", () => {
    const lines: string[] = [];
    const log = createLogger({ env: { BOTYARD_LOG_FORMAT: "pretty" }, now: () => 5000, write: (s) => lines.push(s) });
    log.child({ worker: 2 }).info("jobs", "done\nnext", { result: { ok: true } });
    expect(lines[0]).toContain('1970-01-01T00:00:05.000Z INFO [jobs] done\\nnext');
    expect(lines[0]).toContain('result={"ok":true}');
    expect(lines[0]).toContain("worker=2");
    expect(lines[0]!.trimEnd().split("\n")).toHaveLength(1);
  });

  it("isolates concurrent async contexts, including viewer updates", async () => {
    const lines: string[] = [];
    const log = createLogger({ format: "json", write: (s) => lines.push(s) });
    await Promise.all(["a", "b"].map((id) => runWithLogContext({ requestId: id }, async () => {
      await Promise.resolve();
      updateLogContext({ userId: id + "-user" });
      await Promise.resolve();
      log("http", id);
    })));
    expect(lines.map((s) => JSON.parse(s))).toEqual(["a", "b"].map((id) => expect.objectContaining({ requestId: id, userId: id + "-user", msg: id })));
    expect(currentLogContext()).toBeUndefined();
  });

  it("masks credentials throughout messages, child fields, nested arrays, keys and Errors", () => {
    const secrets = ["literal$&", "changed"];
    let active = [secrets[0]!];
    const lines: string[] = [];
    const log = createLogger({ format: "json", write: (s) => lines.push(s), getActiveSecrets: () => active }).child({ base: "literal$&" });
    const keys = ["authorization", "cookie", "set-cookie", "password", "secret", "token", "apikey", "api_key", "privatekey",
      "private_key", "clientsecret", "client_secret", "x-api-key", "secretkey", "secret_key", "credential", "accessToken"];
    const error = Object.assign(new Error("Bearer hidden.bearer"), { code: "E_FAIL", status: 502 });
    log("security", "literal$&", {
      nested: [Object.fromEntries(keys.map((key) => [key.toUpperCase(), "hidden.value"]))],
      error, url: "https://user:hidden.pass@host/path", payload: "v1.hidden.tag.body v2.kid.salt.iv.tag.hidden",
      pem: "-----BEGIN OPENSSH PRIVATE KEY-----\nhidden.pem\n-----END OPENSSH PRIVATE KEY-----",
      "literal$&": "another literal$&",
    });
    active = secrets;
    log("worker", "changed");
    expect(lines.join("")).not.toMatch(/literal\$&|hidden|user:|changed/);
    expect(JSON.parse(lines[0]!)).toMatchObject({ url: "https://[REDACTED]@host/path", error: { name: "Error", code: "E_FAIL", status: 502, message: "Bearer [REDACTED]" } });
  });

  it("bounds cycles, repeated graphs, long strings, arrays, binary data and throwing getters", () => {
    const obj: Record<string, unknown> = { get unreadable() { throw new Error("do not execute"); } };
    obj.self = obj;
    let tree: unknown = obj;
    for (let n = 0; n < 16; n++) tree = Array(100).fill(tree);
    const result = redactLogValue({ obj, bytes: Buffer.alloc(100), long: "x".repeat(50_000), tree });
    expect(result).toMatchObject({ obj: { self: "[Circular]" }, bytes: "[Binary]", long: "[Truncated]" });
    expect(JSON.stringify(result).length).toBeLessThan(10_000);
  });

  it("masks entire envelopes when a registered secret overlaps their contents", () => {
    const result = redactLogValue("v2.keypart.salt.iv.tag.hidden keypart+suffix", ["keypart", "keypart+suffix"]);
    expect(result).toBe("[REDACTED] [REDACTED]");
  });
});

describe("console notices", () => {
  it("go to their own stream, never into the JSON lines, and are skipped when silent", () => {
    const lines: string[] = [];
    const notices: string[] = [];
    const log = createLogger({ format: "json", write: (s) => lines.push(s), writeNotice: (s) => notices.push(s) });
    log.notice("Setup code: ABCDE");
    log("auth", "logged");
    expect(notices).toEqual(["Setup code: ABCDE\n"]);
    expect(lines.map((line) => JSON.parse(line).msg)).toEqual(["logged"]);

    const quiet: string[] = [];
    createLogger({ silent: true, writeNotice: (s) => quiet.push(s) }).notice("hidden");
    expect(quiet).toEqual([]);
  });
});
