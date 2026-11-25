import { generateKeyPairSync } from "node:crypto";
import { Storage } from "@google-cloud/storage";
import { afterEach, expect, it, vi } from "vitest";
import { GcsObjectStore } from "./gcs.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("generates V4 GET and PUT signatures offline with a local signing key", async () => {
  vi.stubEnv("STORAGE_EMULATOR_HOST", undefined);
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const storage = new Storage({
    projectId: "botyard-test",
    credentials: {
      client_email: "test@example.invalid",
      private_key: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    },
  });
  const store = new GcsObjectStore({ storage, bucket: "example-bucket", prefix: "files/" });
  const urls = [];
  for (const method of ["GET", "PUT"] as const) {
    const url = new URL((await store.signedUrl("a/b", { method, expiresInSeconds: 60 }))!);
    expect(url.pathname).toBe("/example-bucket/files/a/b");
    expect(url.searchParams.get("X-Goog-Algorithm")).toBe("GOOG4-RSA-SHA256");
    expect(url.searchParams.get("X-Goog-Expires")).toBe("60");
    expect(url.searchParams.get("X-Goog-Signature")).toMatch(/^[0-9a-f]{512}$/);
    urls.push(url.href);
  }
  expect(urls[0]).not.toBe(urls[1]);
});
