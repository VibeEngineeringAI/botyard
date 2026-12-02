import { createCipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createKeyringSecrets,
  createLocalKeyringProvider,
  createSecrets,
  createSecretsFromEnv,
  generateWrappedKey,
  parseSecretKeyring,
  parseSignature,
  unwrapKeyring,
  type DecryptInfo,
} from "./secrets.ts";

/** The original v1 encryption, byte for byte, to prove old stored values still open. */
function encryptV1(secretKey: string, plain: string): string {
  const key = Buffer.from(hkdfSync("sha256", secretKey, "", "botyard secrets v1", 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

/** Flips one bit of the base64url field at `index`. */
function tamper(encrypted: string, index: number): string {
  const parts = encrypted.split(".");
  const bytes = Buffer.from(parts[index]!, "base64url");
  bytes[0]! ^= 1;
  parts[index] = bytes.toString("base64url");
  return parts.join(".");
}

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

describe("encryption", () => {
  it("writes v2 under the active key and reads it back", () => {
    const secrets = createSecrets(A);
    const encrypted = secrets.encrypt("sk-live-123");
    expect(encrypted).toMatch(/^v2\.legacy\.[\w-]{22}\.[\w-]{16}\.[\w-]{22}\.[\w-]+$/);
    expect(encrypted).not.toContain("sk-live");
    expect(secrets.decrypt(encrypted)).toBe("sk-live-123");
    expect(secrets.decrypt(secrets.encrypt(""))).toBe("");
    expect(secrets.decrypt(secrets.encrypt("ünïcødé ✓"))).toBe("ünïcødé ✓");
  });

  it("uses a fresh salt and IV (so a fresh AES key) for every value", () => {
    const secrets = createSecrets(A);
    const values = Array.from({ length: 20 }, () => secrets.encrypt("same"));
    expect(new Set(values).size).toBe(20);
    expect(new Set(values.map((v) => v.split(".")[2])).size).toBe(20);
    expect(new Set(values.map((v) => v.split(".")[3])).size).toBe(20);
  });

  it("still opens v1 values written by the old code, under any configured key", () => {
    const legacyOnly = createSecrets(A);
    expect(legacyOnly.decrypt(encryptV1(A, "old secret"))).toBe("old secret");
    expect(legacyOnly.keyIdOf(encryptV1(A, "x"))).toBe("v1");
    expect(legacyOnly.needsRotation(encryptV1(A, "x"))).toBe(true);

    // After rotation to a keyring, v1 values made under the old key or a previous key still open.
    const rotated = createSecretsFromEnv({ BOTYARD_SECRET_KEYS: `k2:${C}`, BOTYARD_SECRET_KEY: A, BOTYARD_SECRET_KEY_PREVIOUS: B });
    expect(rotated.decrypt(encryptV1(A, "from legacy"))).toBe("from legacy");
    expect(rotated.decrypt(encryptV1(B, "from previous"))).toBe("from previous");
    // v1 has no additional data; a caller that already passes aad still reads it.
    expect(rotated.decrypt(encryptV1(A, "with aad"), { aad: "ctx" })).toBe("with aad");
    expect(() => rotated.decrypt(encryptV1("z".repeat(64), "unknown"))).toThrow(/none of the configured keys/);
  });

  it("binds a value to its AAD and its key id", () => {
    const secrets = createSecrets(A);
    const bound = secrets.encrypt("hook secret", { aad: "webhook:1" });
    expect(secrets.decrypt(bound, { aad: "webhook:1" })).toBe("hook secret");
    expect(() => secrets.decrypt(bound, { aad: "webhook:2" })).toThrow(/different record/);
    expect(() => secrets.decrypt(bound)).toThrow(/different record/);
    // Unbound values are refused where AAD is expected, unless the migration flag allows them.
    const unbound = secrets.encrypt("plain");
    expect(() => secrets.decrypt(unbound, { aad: "webhook:1" })).toThrow();
    expect(secrets.decrypt(unbound, { aad: "webhook:1", allowUnbound: true })).toBe("plain");
    // allowUnbound never lets a value bound elsewhere through.
    expect(() => secrets.decrypt(bound, { aad: "webhook:2", allowUnbound: true })).toThrow();

    // Relabelling the key id fails authentication even when both keys hold the same material.
    const twins = createKeyringSecrets({ keys: [{ id: "one", secret: A }, { id: "two", secret: A }] });
    const relabelled = twins.encrypt("x").replace(/^v2\.one\./, "v2.two.");
    expect(() => twins.decrypt(relabelled)).toThrow(/altered/);
  });

  it("detects tampering with any field", () => {
    const secrets = createSecrets(A);
    const encrypted = secrets.encrypt("value long enough to tamper with");
    for (const index of [2, 3, 4, 5]) expect(() => secrets.decrypt(tamper(encrypted, index))).toThrow();
    expect(() => secrets.decrypt(encrypted.split(".").slice(0, 5).join("."))).toThrow(/Unrecognised/);
    expect(() => secrets.decrypt("v2.legacy.!!.x.y.z")).toThrow(/Unrecognised/);
    // A truncated tag is refused rather than checked short.
    const parts = encrypted.split(".");
    parts[4] = Buffer.from(parts[4]!, "base64url").subarray(0, 4).toString("base64url");
    expect(() => secrets.decrypt(parts.join("."))).toThrow(/Unrecognised/);
    expect(() => secrets.decrypt("plaintext")).toThrow(/Unrecognised/);
  });

  it("names a missing key id without revealing anything else", () => {
    const old = createKeyringSecrets({ keys: [{ id: "gone", secret: A }] });
    const current = createKeyringSecrets({ keys: [{ id: "k2", secret: B }] });
    const encrypted = old.encrypt("x");
    expect(() => current.decrypt(encrypted)).toThrow(/key "gone", which is not configured/);
  });

  it("reads values under a previous key and reports them for rotation", () => {
    const before = createKeyringSecrets({ keys: [{ id: "k1", secret: A }] });
    const after = createKeyringSecrets({ keys: [{ id: "k2", secret: B }, { id: "k1", secret: A }] });
    const old = before.encrypt("v", { aad: "ctx" });
    expect(after.decrypt(old, { aad: "ctx" })).toBe("v");
    expect(after.keyIdOf(old)).toBe("k1");
    expect(after.needsRotation(old)).toBe(true);
    expect(after.needsRotation(after.encrypt("v"))).toBe(false);
    expect(after.keyIdOf("nonsense")).toBeNull();
    expect(after.needsRotation("nonsense")).toBe(false);
    expect(after.activeKeyId).toBe("k2");
    expect(after.configuredKeyIds).toEqual(["k2", "k1"]);
  });

  it("reports each decrypt to onDecrypt", () => {
    const seen: DecryptInfo[] = [];
    const secrets = createKeyringSecrets({ keys: [{ id: "k2", secret: B }, { id: "legacy", secret: A }], onDecrypt: (info) => seen.push(info) });
    secrets.decrypt(encryptV1(A, "a"));
    secrets.decrypt(secrets.encrypt("b", { aad: "x" }), { aad: "x" });
    secrets.decrypt(createKeyringSecrets({ keys: [{ id: "legacy", secret: A }] }).encrypt("c"), { aad: "y", allowUnbound: true });
    expect(seen).toEqual([
      { keyId: "legacy", format: "v1", needsRotation: true, aadBound: false },
      { keyId: "k2", format: "v2", needsRotation: false, aadBound: true },
      { keyId: "legacy", format: "v2", needsRotation: true, aadBound: false },
    ]);
  });
});

describe("parseSecretKeyring", () => {
  it("uses BOTYARD_SECRET_KEY as the legacy key, or the fallback", () => {
    expect(parseSecretKeyring({ BOTYARD_SECRET_KEY: A })).toEqual([{ id: "legacy", secret: A }]);
    expect(parseSecretKeyring({}, B)).toEqual([{ id: "legacy", secret: B }]);
    expect(parseSecretKeyring({ BOTYARD_SECRET_KEY: A }, B)).toEqual([{ id: "legacy", secret: A }]);
    expect(() => parseSecretKeyring({})).toThrow(/No secret key is configured/);
  });

  it("puts BOTYARD_SECRET_KEYS first and keeps BOTYARD_SECRET_KEY as decrypt-only legacy", () => {
    expect(parseSecretKeyring({ BOTYARD_SECRET_KEYS: ` k2:${B} , k1:${C}:with:colons `, BOTYARD_SECRET_KEY: A })).toEqual([
      { id: "k2", secret: B },
      { id: "k1", secret: `${C}:with:colons` },
      { id: "legacy", secret: A },
    ]);
    // An explicit `legacy` entry wins over BOTYARD_SECRET_KEY.
    expect(parseSecretKeyring({ BOTYARD_SECRET_KEYS: `k2:${B},legacy:${C}`, BOTYARD_SECRET_KEY: A })).toEqual([
      { id: "k2", secret: B },
      { id: "legacy", secret: C },
    ]);
  });

  it("adds BOTYARD_SECRET_KEY_PREVIOUS as decrypt-only keys, raw or named", () => {
    expect(parseSecretKeyring({ BOTYARD_SECRET_KEY: A, BOTYARD_SECRET_KEY_PREVIOUS: `${B}, old:${C}` })).toEqual([
      { id: "legacy", secret: A },
      { id: "prev-1", secret: B },
      { id: "old", secret: C },
    ]);
  });

  it("rejects malformed, empty and duplicate entries", () => {
    expect(() => parseSecretKeyring({ BOTYARD_SECRET_KEYS: `k1:${A},k1:${B}` })).toThrow(/repeats key id "k1"/);
    expect(() => parseSecretKeyring({ BOTYARD_SECRET_KEYS: `k1:` })).toThrow(/empty secret/);
    expect(() => parseSecretKeyring({ BOTYARD_SECRET_KEYS: A })).toThrow(/no ":"/);
    expect(() => parseSecretKeyring({ BOTYARD_SECRET_KEYS: `bad.id:${A}` })).toThrow(/invalid key id/);
    expect(() => parseSecretKeyring({ BOTYARD_SECRET_KEYS: `${"x".repeat(33)}:${A}` })).toThrow(/invalid key id/);
    expect(() => parseSecretKeyring({ BOTYARD_SECRET_KEYS: `k1:${A}`, BOTYARD_SECRET_KEY_PREVIOUS: `k1:${B}` })).toThrow(/repeats key id "k1"/);
    expect(() => createKeyringSecrets({ keys: [] })).toThrow();
  });

  it("never puts a secret in an error message", () => {
    for (const env of [{ BOTYARD_SECRET_KEYS: `k1:${A},k1:${B}` }, { BOTYARD_SECRET_KEYS: A }, { BOTYARD_SECRET_KEYS: `bad.id:${A}` }]) {
      try {
        parseSecretKeyring(env);
      } catch (error) {
        expect(String(error)).not.toContain("aaaa");
        expect(String(error)).not.toContain("bbbb");
      }
    }
  });

  it("lists every raw key once", () => {
    const secrets = createSecretsFromEnv({ BOTYARD_SECRET_KEYS: `k2:${B}`, BOTYARD_SECRET_KEY: A, BOTYARD_SECRET_KEY_PREVIOUS: `old:${A}` });
    expect(secrets.allRawKeys()).toEqual([B, A]);
  });
});

describe("signatures", () => {
  it("signs per purpose and verifies across rotation", () => {
    const k1 = createKeyringSecrets({ keys: [{ id: "k1", secret: A }] });
    const rotated = createKeyringSecrets({ keys: [{ id: "k2", secret: B }, { id: "k1", secret: A }] });
    const signature = k1.sign("library-link", "payload");
    expect(signature).toMatch(/^k1\.k1\.[\w-]{43}$/);
    expect(parseSignature(signature)).toEqual({ keyId: "k1", mac: signature.split(".")[2] });
    expect(k1.verify("library-link", "payload", signature)).toBe(true);
    expect(rotated.verify("library-link", "payload", signature)).toBe(true);
    expect(rotated.sign("library-link", "payload")).toMatch(/^k1\.k2\./);
    expect(k1.verify("library-link", new TextEncoder().encode("payload"), signature)).toBe(true);

    expect(k1.verify("approval-pin", "payload", signature)).toBe(false);
    expect(k1.verify("library-link", "payloaD", signature)).toBe(false);
    expect(k1.verify("library-link", "payload", signature.replace(".k1.", ".k9."))).toBe(false);
    expect(k1.verify("library-link", "payload", `${signature.slice(0, -2)}AA`)).toBe(false);
    expect(k1.verify("library-link", "payload", signature.slice(0, -4))).toBe(false);
    expect(createKeyringSecrets({ keys: [{ id: "k2", secret: B }] }).verify("library-link", "payload", signature)).toBe(false);
  });

  it("accepts signatures from before k1 through legacyVerify, under any configured key", () => {
    const secrets = createSecretsFromEnv({ BOTYARD_SECRET_KEYS: `k2:${B}`, BOTYARD_SECRET_KEY: A });
    const old = createHmac("sha256", A).update("payload").digest("hex");
    const legacyVerify = (rawKey: string) => createHmac("sha256", rawKey).update("payload").digest("hex") === old;
    expect(secrets.verify("approval-pin", "payload", old, { legacyVerify })).toBe(true);
    expect(secrets.verify("approval-pin", "payload", old)).toBe(false);
    expect(secrets.verify("approval-pin", "payload", "k1.k2.bad", { legacyVerify: () => true })).toBe(false);
    expect(secrets.verify("approval-pin", "payload", old, { legacyVerify: () => false })).toBe(false);
  });
});

describe("envelope seam", () => {
  it("wraps and unwraps data keys through a MasterKeyProvider", async () => {
    const master = createSecrets(A);
    const provider = createLocalKeyringProvider(master);
    const { key, wrapped } = await generateWrappedKey(provider, "dek1");
    expect(wrapped.provider).toBe("local");
    expect(wrapped.masterKeyId).toBe("legacy");
    expect(JSON.stringify(wrapped)).not.toContain(key.secret);
    const [unwrapped] = await unwrapKeyring(provider, [{ id: "dek1", wrapped }]);
    expect(unwrapped).toEqual(key);
    // The key id is bound: a wrapped key cannot be relabelled.
    await expect(unwrapKeyring(provider, [{ id: "other", wrapped }])).rejects.toThrow();

    const secrets = createKeyringSecrets({ keys: [unwrapped!] });
    expect(secrets.decrypt(secrets.encrypt("through the envelope"))).toBe("through the envelope");
  });
});
