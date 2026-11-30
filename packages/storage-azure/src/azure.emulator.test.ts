import { execFileSync } from "node:child_process";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { describe, beforeAll, afterAll, expect, it } from "vitest";
import { describeDocumentStore, describeObjectStore } from "@botyard/core/testing";
import { AzureBlobObjectStore, CosmosDocumentStore } from "./index.ts";

describe.skipIf(process.env.BOTYARD_TEST_AZURE !== "1")("Azure emulators", () => {
  // scripts/emulators.sh serves these ports; the variables point the suite at emulators started elsewhere.
  const endpoint = process.env.BOTYARD_TEST_AZURE_COSMOS_ENDPOINT ?? "https://localhost:18020";
  const blobEndpoint = process.env.BOTYARD_TEST_AZURE_BLOB_ENDPOINT ?? "http://127.0.0.1:18021/devstoreaccount1";
  const key = "C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==";
  const docs = (now = Date.now) =>
    new CosmosDocumentStore({
      endpoint,
      key,
      databaseId: "botyard",
      containerId: "documents",
      createIfMissing: true,
      now,
    });
  describe("Cosmos", () => {
    const roots = getCACertificates();
    beforeAll(() => {
      const pem = execFileSync("openssl", ["s_client", "-connect", `127.0.0.1:${new URL(endpoint).port}`, "-showcerts"], {
        input: "",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
      }).match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
      if (!pem) throw new Error("Could not read the local emulator certificate.");
      setDefaultCACertificates([...roots, ...pem]);
    });
    afterAll(() => setDefaultCACertificates(roots));
    describeDocumentStore("Cosmos", async ({ now }) => docs(now));
    it("fills query pages across expired keys", async () => {
      let now = Date.now();
      const store = docs(() => now);
      const pk = crypto.randomUUID();
      try {
        for (const sk of ["a", "b", "c", "d", "e", "f"]) {
          await store.put(pk, sk, {}, "ace".includes(sk) ? { expiresAt: now + 60_000 } : {});
        }
        now += 60_000;
        const first = await store.query(pk, { limit: 2 });
        expect(first.items.map((doc) => doc.sk)).toEqual(["b", "d"]);
        expect(first.cursor).toBeDefined();
        const last = await store.query(pk, { cursor: first.cursor, limit: 2 });
        expect(last.items.map((doc) => doc.sk)).toEqual(["f"]);
        expect(last.cursor).toBeUndefined();
      } finally {
        await store.close();
      }
    });
    it("serializes concurrent unconditional puts", async () => {
      const store = docs();
      const pk = crypto.randomUUID();
      try {
        const writes = await Promise.all(Array.from({ length: 12 }, (_, i) => store.put(pk, "same", { i })));
        expect(writes.map((w) => w.version).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
      } finally {
        await store.close();
      }
    });
    it("orders and bounds the entire key alphabet in ASCII byte order", async () => {
      const store = docs();
      const pk = crypto.randomUUID();
      const keys = Array.from("#-./0123456789:@ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz");
      try {
        await Promise.all(keys.map((sk) => store.put(pk, sk, {})));
        expect((await store.query(pk)).items.map((doc) => doc.sk)).toEqual(keys);
        expect((await store.query(pk, { from: "/", to: "a", reverse: true })).items.map((doc) => doc.sk)).toEqual(
          keys.filter((k) => k >= "/" && k < "a").reverse(),
        );
      } finally {
        await store.close();
      }
    });
    it("can guard an absent key and preserve it as absent", async () => {
      const store = docs();
      const pk = crypto.randomUUID();
      try {
        await store.transact(pk, [
          { type: "check", sk: "missing", condition: "absent" },
          { type: "put", sk: "winner", data: {} },
        ]);
        expect(await store.get(pk, "missing")).toBeNull();
        expect((await store.get(pk, "winner"))?.version).toBe(1);
      } finally {
        await store.close();
      }
    });
  });
  const accountKey = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
  const blobs = (now = Date.now) =>
    new AzureBlobObjectStore({
      container: "botyard",
      connectionString: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${accountKey};BlobEndpoint=${blobEndpoint}`,
      prefix: "suite/",
      createIfMissing: true,
      now,
    });
  describeObjectStore("Azurite", async ({ now }) => blobs(now));
  it("reads nothing from a range the service refuses with 416", async () => {
    // Azurite answers a start at the end of a blob with an empty 206 where Azure answers 416;
    // a bounded range of an empty blob is refused by both.
    const store = blobs();
    const key = crypto.randomUUID();
    const written = await store.put(key, new Uint8Array(0));
    try {
      const got = await store.get(key, { range: { start: 0, end: 5 } });
      expect(got).toMatchObject({ key, size: 0, etag: written.etag });
      expect((await got!.bytes()).byteLength).toBe(0);
    } finally {
      await store.delete(key);
    }
  });
  it("returns identical metadata and etags through put, head and list", async () => {
    const store = blobs();
    const key = crypto.randomUUID();
    const written = await store.put(key, new Uint8Array([1]), { metadata: { "-tag": "  spaced  " } });
    try {
      expect(await store.head(key)).toEqual(written);
      expect((await store.list(key)).items).toEqual([written]);
    } finally {
      await store.delete(key);
    }
  });
  it("uploads and downloads through blob-scoped shared-key SAS URLs", async () => {
    const store = blobs();
    const name = crypto.randomUUID();
    await store.put(name, new Uint8Array());
    try {
      const put = await store.signedUrl(name, { method: "PUT", expiresInSeconds: 60 });
      expect(
        (await fetch(put!, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body: "signed" })).status,
      ).toBe(201);
      const get = await store.signedUrl(name, { method: "GET", expiresInSeconds: 60 });
      expect(await (await fetch(get!)).text()).toBe("signed");
    } finally {
      await store.delete(name);
    }
  });
});
